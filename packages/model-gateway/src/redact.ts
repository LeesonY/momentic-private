/**
 * Outbound redaction for model context. A text part can itself be a JSON
 * document. Walk complete objects/arrays before re-encoding them; apply the
 * text rules to individual decoded strings, never to their enclosing JSON.
 * Free text is not a document: do not search it for parseable JSON islands.
 */
import { createHash } from 'node:crypto';
import type { ModelMessage, ModelPart } from '@localqa/contracts';

export const REDACTED = '[redacted]';

// Node >=24 supports the source of a JSON primitive and raw number tokens.
// Keep full-width numeric IDs exact when re-encoding a neighboring field.
interface RawJsonNumber {
  readonly rawJSON: string;
}
const losslessJson = JSON as unknown as {
  parse(
    text: string,
    reviver: (
      key: string,
      value: unknown,
      context: { source?: string },
    ) => unknown,
  ): unknown;
  rawJSON(text: string): RawJsonNumber;
  isRawJSON(value: unknown): value is RawJsonNumber;
};

const SENSITIVE_KEY =
  /(?:pass(?:word|wd|phrase)?|pwd|secret|client[-_]?secret|secret[-_]?key|token|(?:access|refresh|id|session|bearer|api|auth|csrf|xsrf|verification|one[-_]?time)[-_]?token|api[-_]?key|apikey|access[-_]?key|private[-_]?key|kms[-_]?key|auth|authorization|credential(?:s)?|session(?:[-_]?id)?|cookie|set[-_]?cookie|(?:jsession|php)?sid|otp|one[-_]?time[-_]?(?:code|password)|verification[-_]?code|passcode|pin|cvv|cvc|card[-_]?number|ssn|csrf(?:[-_]?token)?|xsrf(?:[-_]?token)?|signature|salt|vault)/i;
const KEY_BOUNDARY_START = '(?<![A-Za-z0-9_])';
const LEGACY_KEY_SUFFIX = new RegExp(
  `${KEY_BOUNDARY_START}${SENSITIVE_KEY.source}$`,
  'i',
);
const SENSITIVE_KEY_NAMES = new Set([
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'secret',
  'clientsecret',
  'secretkey',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'authtoken',
  'bearertoken',
  'apitoken',
  'csrftoken',
  'xsrftoken',
  'verificationtoken',
  'apikey',
  'accesskey',
  'privatekey',
  'kmskey',
  'auth',
  'authorization',
  'credential',
  'credentials',
  'session',
  'sessionid',
  'cookie',
  'setcookie',
  'jsessionid',
  'phpsessid',
  'sid',
  'otp',
  'passcode',
  'pin',
  'cvv',
  'cvc',
  'cardnumber',
  'ssn',
  'signature',
  'salt',
  'vault',
  'onetimecode',
  'onetimepassword',
  'verificationcode',
]);
const KEY_PREFIXES = ['x', 'set', 'csrf', 'xsrf', 'auth', 'bearer', 'proxy'];
const KEY_SEPARATORS = /[-_\s.]/g;

export function isSensitiveKey(key: string): boolean {
  // Match complete keys, not words such as tokenCount or max_tokens. The
  // legacy text rule also recognized suffixes at word boundaries (db-password).
  const normalized = key.toLowerCase().replace(KEY_SEPARATORS, '');
  return (
    SENSITIVE_KEY_NAMES.has(normalized) ||
    KEY_PREFIXES.some(
      (prefix) =>
        normalized.startsWith(prefix) &&
        SENSITIVE_KEY_NAMES.has(normalized.slice(prefix.length)),
    ) ||
    LEGACY_KEY_SUFFIX.test(key)
  );
}

// Use the same normalized names, prefixes and separators in text (the
// matchers are case-insensitive). The legacy branch keeps spellings such as
// pass and legacy suffix matches. Neither branch inspects JSON structure.
// Gaps between required ASCII letters cannot consume the next letter. Only
// the trailing gap needs the guard against backtracking into label whitespace.
const INTER_LETTER_GAP = `${KEY_SEPARATORS.source}*`;
const KEY_GAP = `${INTER_LETTER_GAP}(?!${KEY_SEPARATORS.source})`;
const formatAliases = (names: Iterable<string>) =>
  Array.from(names, (name) => [...name].join(INTER_LETTER_GAP)).join('|');
const NORMALIZED_TEXT_KEY = `(?:(?:${formatAliases(KEY_PREFIXES)})${INTER_LETTER_GAP})?(?:${formatAliases(SENSITIVE_KEY_NAMES)})${KEY_GAP}`;
const LEGACY_TEXT_KEY = `(?:(?:(?:${KEY_PREFIXES.join('|')})[-_.]?)?${SENSITIVE_KEY.source}|one time (?:code|password)|verification code)`;
// A normalized quoted alias must occupy the entire quoted label. Bare
// aliases cannot borrow the closing quote of a public key.
const QUOTED_KEY = String.raw`(?<quote>\\?["'])${INTER_LETTER_GAP}${NORMALIZED_TEXT_KEY}\k<quote>`;
const BARE_KEY = `(?<![A-Za-z0-9_.-])[-_.]*${NORMALIZED_TEXT_KEY}`;
const LEGACY_KEY = `${KEY_BOUNDARY_START}["']?(?:\\\\["'])?${LEGACY_TEXT_KEY}(?<legacyQuote>(?:\\\\["'])?["']?)`;
// Take only a quoted key token, with at least one escape. Decode that token
// for classification; the spelling and offsets used for masking stay raw.
const ESCAPED_JSON_KEY = String.raw`(?<escapedKey>(?<!\\)"[^"\\\x00-\x1f]*\\.(?:[^"\\\x00-\x1f]|\\.)*")`;
const TEXT_KEY = `(?:${QUOTED_KEY}|${LEGACY_KEY}|${BARE_KEY}|${ESCAPED_JSON_KEY})`;
const KEY_LABEL = `${TEXT_KEY}\\s*[:=]`;
// For lookahead, require a paired key quote and a separator outside it. A
// quoted value containing a label-like prefix is still a value. A bare
// label can carry a legacy namespace (e.g. db/password), but cannot run
// across assignment, container or token delimiters.
const ADJACENT_LABEL = new RegExp(
  String.raw`(?:${ESCAPED_JSON_KEY}|(?<delimiter>\\?["'])(?<quoted>(?:(?!\k<delimiter>)[^\\\r\n])+)\k<delimiter>|(?<bare>[^\s"'\x60[\]{}()<>,;:=&]+))\s*[:=]`,
  'y',
);

function isSensitiveEscapedKey(token: string): boolean {
  try {
    return isSensitiveKey(JSON.parse(token) as string);
  } catch {
    return false; // Not a valid JSON string token.
  }
}

const QUOTED_VALUE =
  String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|` +
  '`(?:[^`\\\\]|\\\\.)*`';
const ESCAPED_VALUE = String.raw`\\"(?:[^\\\n]|\\\\|\\(?!"))*\\"|\\'(?:[^\\\n]|\\\\|\\(?!'))*\\'`;
const BARE_VALUE = String.raw`[^\s,;&)\]}<>]+`;
// Every assignment starts at a quote/escape, a bare leading separator, or
// the start of an ASCII word. Neither bare rule can start inside that word
// (the lookbehind rejects it). Skip whole runs but validate each candidate
// against the original text at its exact offset.
const KEY_START = /[\\"'.-]|\w+/g;
const KEY_VALUE_AT = new RegExp(
  `(?<label>${KEY_LABEL})(?<gap>\\s*)(?!\\[redacted\\])(?<value>${QUOTED_VALUE}|${ESCAPED_VALUE}|${BARE_VALUE})`,
  'iy',
);
const HEADER_VALUE = String.raw`(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\n"',}\];]*)`;
const KEY_LABEL_AT = new RegExp(KEY_LABEL, 'iy');
const HEADERS = new RegExp(
  `((?<![A-Za-z0-9_-])(?:(?:set-)?cookie|authorization)(?![A-Za-z0-9_-])\\s*[:=]\\s*)(${HEADER_VALUE})`,
  'gi',
);
const MAY_HAVE_HEADER = /(?:cookie|authorization)\s*[:=]/i;
const MAY_HAVE_QUERY = /[?&#]/u;
const BEARER = /\b(?:Bearer|Basic)\s+([A-Za-z0-9\-._~+/=]{8,})/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
// Preserve the old URL bound for existing names. For new aliases, also
// respect the legacy assignment rule's semicolon field boundary.
const QUERY_SECRET = new RegExp(
  `(?<legacy>[?&#]${LEGACY_TEXT_KEY}=)[^&#\\s"'<>]*|(?<normalized>[?&#][-_.]*${NORMALIZED_TEXT_KEY}=)[^&#;\\s"'<>]*`,
  'gi',
);
const DATA_IMAGE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/gi;
const TRANSPORT_IMAGE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const REDACTED_IMAGE = 'data:image;base64,[redacted]';
const MAX_JSON_DEPTH = 64;

type Range = { start: number; end: number; replacement: string };
interface TextPolicy {
  known: ReadonlySet<string>;
  maxKnownLength: number;
  image: RegExp;
}

function secretForms(secret: string): string[] {
  if (!secret || secret.length < 4) return [];
  const forms = [secret];
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) forms.push(escaped);
  try {
    const uri = encodeURIComponent(secret);
    if (uri !== secret) forms.push(uri);
  } catch (error) {
    // Invalid UTF-16 has no URI representation. Retain the other matches.
    if (!(error instanceof URIError)) throw error;
  }
  return forms;
}

/** Removes a concrete secret even when there is no key next to it. */
export function hideSecret(text: string, secret: string): string {
  for (const form of secretForms(secret))
    if (form !== REDACTED) text = text.replaceAll(form, REDACTED);
  return text;
}

function textPolicy(
  knownSecrets: readonly string[],
  image: RegExp,
): TextPolicy {
  const known = new Set(knownSecrets.flatMap(secretForms));
  known.delete(REDACTED);
  let maxKnownLength = 0;
  for (const form of known)
    maxKnownLength = Math.max(maxKnownLength, form.length);
  return { known, maxKnownLength, image };
}

function knownRanges(text: string, policy: TextPolicy): Range[] {
  const ranges: Range[] = [];
  for (const form of policy.known) {
    for (
      let start = text.indexOf(form);
      start >= 0;
      start = text.indexOf(form, start + form.length)
    )
      ranges.push({ start, end: start + form.length, replacement: REDACTED });
  }
  return ranges;
}

function containsKnown(text: string, policy: TextPolicy): boolean {
  for (const form of policy.known) if (text.includes(form)) return true;
  return false;
}

function applyRanges(text: string, ranges: Range[]): string {
  if (!ranges.length) return text;
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  let safe = '';
  let cursor = 0;
  for (let i = 0; i < ranges.length;) {
    const { start, replacement } = ranges[i++]!;
    let end = ranges[i - 1]!.end;
    while (i < ranges.length && ranges[i]!.start < end)
      end = Math.max(end, ranges[i++]!.end);
    safe += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return safe + text.slice(cursor);
}

/** Bound an already identified credential value. Braces count as quoting
 * here: mask the complete value, not its first token. No object parsing or
 * search for independent JSON snippets in the surrounding prose. */
function credentialValueEnd(text: string, start: number): number {
  const closer: string[] = [];
  let quote = '';
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '{' || ch === '[') closer.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') {
      if (closer.pop() !== ch) return text.length;
      if (!closer.length) return i + 1;
    }
  }
  return text.length;
}

type AddRange = (start: number, end: number, replacement?: string) => void;

function adjacentLabelEnd(text: string, start: number): number {
  ADJACENT_LABEL.lastIndex = start;
  const groups = ADJACENT_LABEL.exec(text)?.groups;
  if (groups?.['escapedKey'] !== undefined)
    return isSensitiveEscapedKey(groups['escapedKey'])
      ? ADJACENT_LABEL.lastIndex
      : 0;
  const key = groups?.['quoted'] ?? groups?.['bare'];
  if (key !== undefined && isSensitiveKey(key)) return ADJACENT_LABEL.lastIndex;
  // Keep the existing bare rules for multi-word aliases; the legacy rule
  // allows unpaired quotes, so don't use it to look inside a quoted value.
  if (/^\\?["']/.test(text.slice(start, start + 2))) return 0;
  KEY_LABEL_AT.lastIndex = start;
  return KEY_LABEL_AT.test(text) ? KEY_LABEL_AT.lastIndex : 0;
}

function nextAssignment(text: string, from: number, lastSeparator: number) {
  // None of the sticky matchers can match a label beyond its final separator.
  if (from >= lastSeparator) return null;
  KEY_START.lastIndex = from;
  for (
    let start = KEY_START.exec(text);
    start && start.index < lastSeparator;
    start = KEY_START.exec(text)
  ) {
    KEY_VALUE_AT.lastIndex = start.index;
    const match = KEY_VALUE_AT.exec(text);
    if (match) return match;
  }
  return null;
}

function redactAssignments(
  text: string,
  lastSeparator: number,
  add: AddRange,
): void {
  // The matchers are reused across decoded JSON leaves. Their scans never
  // recurse into redaction and every global/sticky cursor is set before use.
  const maskedThrough = MAY_HAVE_HEADER.test(text)
    ? new Map<number, number>()
    : undefined;
  for (
    let match = nextAssignment(text, 0, lastSeparator);
    match;
    match = nextAssignment(text, KEY_VALUE_AT.lastIndex, lastSeparator)
  ) {
    const {
      label = '',
      gap = '',
      value = '',
      quote,
      legacyQuote,
      escapedKey,
    } = match.groups ?? {};
    if (escapedKey !== undefined && !isSensitiveEscapedKey(escapedKey)) {
      // A public or malformed key isn't a recognized assignment. In
      // particular, don't skip an independent sensitive label after it.
      KEY_VALUE_AT.lastIndex = match.index + 1;
      continue;
    }
    const labelEnd = match.index + label.length;
    const start = labelEnd + gap.length;
    // An adjacent sensitive label owns its value, even across a newline.
    if (start < lastSeparator && adjacentLabelEnd(text, start)) {
      KEY_VALUE_AT.lastIndex = start;
      continue;
    }
    const end = /^[{[]/.test(value)
      ? credentialValueEnd(text, start)
      : // The bare assignment can itself be inside a quoted sentence/field.
        KEY_VALUE_AT.lastIndex - Number(/^[^"'\\]+["']$/.test(value));
    if (end > KEY_VALUE_AT.lastIndex) KEY_VALUE_AT.lastIndex = end;
    const closingQuote = escapedKey ? '"' : (quote ?? legacyQuote ?? '');
    const replacement = closingQuote.includes('\\"')
      ? `\\"${REDACTED}\\"`
      : closingQuote
        ? `"${REDACTED}"`
        : REDACTED;
    maskedThrough?.set(labelEnd, end);
    add(start, end, replacement);
  }
  if (!maskedThrough) return;
  HEADERS.lastIndex = 0;
  for (let match = HEADERS.exec(text); match; match = HEADERS.exec(text)) {
    const start = match.index + match[1]!.length;
    const value = match[2]!;
    const valueIsBounded = /^(?:["']|\[redacted\])/u.test(value);
    const opening = valueIsBounded ? undefined : /[[{]/u.exec(value)?.index;
    const end =
      opening === undefined
        ? HEADERS.lastIndex
        : Math.max(
            HEADERS.lastIndex,
            credentialValueEnd(text, start + opening),
          );
    const peer = start < lastSeparator ? adjacentLabelEnd(text, start) : 0;
    // A cookie pair is a header value, not a separate label. For other
    // adjacent labels, defer to the assignment only if its mask covers the
    // existing header bound; retain that bound for opaque multi-word values.
    if (peer && !(text[peer - 1] === '=' && /cookie\s*:/i.test(match[1]!))) {
      const covered = maskedThrough.get(peer) ?? peer;
      if (
        covered >= end ||
        !text.slice(covered, end).trim() ||
        text.slice(peer, end).trim() === REDACTED
      ) {
        HEADERS.lastIndex = start;
        continue;
      }
    }
    if (end > HEADERS.lastIndex) HEADERS.lastIndex = end;
    add(start, end);
  }
}

function redactQuery(text: string, add: AddRange): void {
  QUERY_SECRET.lastIndex = 0;
  for (
    let match = QUERY_SECRET.exec(text);
    match;
    match = QUERY_SECRET.exec(text)
  ) {
    const start =
      match.index +
      (match.groups?.['legacy'] ?? match.groups?.['normalized'] ?? '').length;
    // Only follow bracketed values at this parameter's value boundary.
    let end = start;
    while (text[end] === '[' || text[end] === '{')
      end = credentialValueEnd(text, end);
    QUERY_SECRET.lastIndex = Math.max(QUERY_SECRET.lastIndex, end);
    add(start, QUERY_SECRET.lastIndex);
  }
}

function redactProse(
  text: string,
  policy: TextPolicy,
  ranges = knownRanges(text, policy),
): string {
  // Collect all hits on the original text. Replacing a known substring
  // first can hide its label (e.g. "token" in "access_token").
  const add: AddRange = (start, end, replacement = REDACTED) => {
    ranges.push({ start, end, replacement });
  };
  // Assignments, headers, query parameters and data URLs all require a
  // separator. Still scan bare credentials (Bearer/Basic, JWT) and retain
  // exact known hits when a decoded leaf has no separator.
  const colon = text.lastIndexOf(':');
  const equals = text.lastIndexOf('=');
  const lastSeparator = Math.max(colon, equals);
  if (lastSeparator >= 0) redactAssignments(text, lastSeparator, add);
  if (equals >= 0 && MAY_HAVE_QUERY.test(text)) redactQuery(text, add);
  for (const match of text.matchAll(BEARER)) {
    const end = match.index + match[0].length;
    add(end - match[1]!.length, end);
  }
  for (const match of text.matchAll(JWT))
    add(match.index, match.index + match[0].length);
  if (colon >= 0) {
    for (const match of text.matchAll(policy.image))
      add(match.index, match.index + match[0].length, REDACTED_IMAGE);
  }
  return applyRanges(text, ranges);
}

// Used only after parsing a COMPLETE document. JSON.parse alone can't detect
// duplicate keys (the earlier values have already vanished). Check the raw
// document's keys and exact container ranges before any re-serialization.
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[[\]{}:,]|[^\s"[\]{}:,]+/g;
function inspectJson(
  text: string,
  value: unknown,
  policy: TextPolicy,
  exact: Range[],
) {
  const tokens = text.matchAll(JSON_TOKEN);
  const next = () => tokens.next().value!;
  const known = new WeakSet<object>();
  const safeRanges: Array<{ start: number; end: number }> = [];
  let duplicate = false;
  let knownCoversSensitiveKey = false;
  const recordScalar = (token: RegExpMatchArray, decoded: string) => {
    if (!exact.length || !containsKnown(decoded, policy)) return;
    safeRanges.push({
      start: token.index!,
      end: token.index! + token[0].length,
    });
  };
  function visit(
    node: unknown,
    first: RegExpMatchArray,
    depth: number,
  ): boolean {
    const object = first[0] === '{';
    if (!object && first[0] !== '[') {
      if (policy.known.size)
        recordScalar(
          first,
          first[0].startsWith('"')
            ? (JSON.parse(first[0]) as string)
            : first[0],
        );
      return true;
    }
    if (depth >= MAX_JSON_DEPTH) return false;
    const fields = object ? new Set<string>() : undefined;
    const closer = object ? '}' : ']';
    let token = next();
    for (let index = 0; token[0] !== closer; index++) {
      let child: unknown;
      if (fields) {
        const key = JSON.parse(token[0]) as string;
        duplicate ||= fields.has(key);
        fields.add(key);
        if (exact.length) {
          if (!knownCoversSensitiveKey && isSensitiveKey(key)) {
            const keyStart = token.index!;
            knownCoversSensitiveKey = exact.some(
              ({ start, end }) =>
                start < keyStart + token[0].length && end > keyStart,
            );
          }
          recordScalar(token, key);
        }
        child =
          node && typeof node === 'object'
            ? (node as Record<string, unknown>)[key]
            : undefined;
        next(); // colon
        token = next();
      } else if (Array.isArray(node)) child = node[index];
      if (!visit(child, token, depth + 1)) return false;
      token = next();
      if (token[0] === ',') token = next();
    }
    const end = token.index! + 1;
    const start = first.index!;
    if (
      node &&
      typeof node === 'object' &&
      end - start <= policy.maxKnownLength &&
      policy.known.has(text.slice(start, end))
    ) {
      known.add(node);
      safeRanges.push({ start, end });
    }
    return true;
  }
  const valid = visit(value, next(), 0);
  // A verbatim match across syntax that is not an entire subtree cannot be
  // safely spliced into the JSON. Fall back to masking this document/leaf.
  safeRanges.sort((a, b) => a.start - b.start);
  let cursor = 0;
  let coveredUntil = 0;
  const unsafeExact = exact
    .sort((a, b) => a.start - b.start)
    .some(({ start, end }) => {
      while (safeRanges[cursor] && safeRanges[cursor]!.start <= start)
        coveredUntil = Math.max(coveredUntil, safeRanges[cursor++]!.end);
      return coveredUntil < end;
    });
  return {
    known,
    duplicate,
    knownCoversSensitiveKey,
    tooDeep: !valid,
    unsafeExact,
  };
}

function redactStructuredLeaf(value: unknown): string | string[] {
  return Array.isArray(value) ? (value.length ? [REDACTED] : []) : REDACTED;
}

function redactValue(
  value: unknown,
  policy: TextPolicy,
  depth: number,
  known: WeakSet<object>,
): unknown {
  if (typeof value === 'string')
    return redactTextAt(value, policy, depth, true);
  if (value === null || typeof value !== 'object')
    return policy.known.has(String(value)) ? REDACTED : value;
  if (losslessJson.isRawJSON(value))
    return containsKnown(value.rawJSON, policy) ? REDACTED : value;
  if (known.has(value) || depth >= MAX_JSON_DEPTH)
    return redactStructuredLeaf(value);
  if (Array.isArray(value)) {
    const safe = value.map((item: unknown) =>
      redactValue(item, policy, depth + 1, known),
    );
    return safe.some((item, index) => item !== value[index]) ? safe : value;
  }
  let changed = false;
  const fields = Object.entries(value).map(([key, item]: [string, unknown]) => {
    const safeKey = redactProse(key, policy);
    const safe = isSensitiveKey(key)
      ? redactStructuredLeaf(item)
      : redactValue(item, policy, depth + 1, known);
    if (safeKey !== key || safe !== item) changed = true;
    return [safeKey, safe];
  });
  return changed ? Object.fromEntries(fields) : value;
}

function redactDuplicateJson(
  text: string,
  policy: TextPolicy,
  depth: number,
  exact: Range[],
  fallback: string,
): string {
  const safe = redactProse(text, policy, exact);
  try {
    JSON.parse(safe);
  } catch {
    return fallback;
  }
  // Keep the text-rule result (including duplicate keys), but never return
  // opaque escaped values left over by that rule. Check every surviving
  // token, not a JSON.parse object where earlier values disappear.
  const tokens = [...safe.matchAll(JSON_TOKEN)].map(([token]) => token);
  const marker = JSON.stringify(REDACTED);
  for (const [index, token] of tokens.entries()) {
    if (!token.startsWith('"')) {
      if (containsKnown(token, policy)) return fallback;
      continue;
    }
    const decoded = JSON.parse(token) as string;
    if (tokens[index + 1] !== ':') {
      if (redactTextAt(decoded, policy, depth + 1, true) !== decoded)
        return fallback;
      continue;
    }
    if (redactProse(decoded, policy) !== decoded) return fallback;
    if (!isSensitiveKey(decoded)) continue;
    const next = tokens[index + 2];
    if (next === marker) continue;
    if (
      next === '[' &&
      (tokens[index + 3] === ']' ||
        (tokens[index + 3] === marker && tokens[index + 4] === ']'))
    )
      continue;
    return fallback;
  }
  return safe;
}

function redactTextAt(
  text: string,
  policy: TextPolicy,
  depth: number,
  leaf = false,
): string {
  if (!text || text === REDACTED) return text;
  const exact = knownRanges(text, policy);
  const trimmed = text.trim();
  if (leaf && policy.known.has(trimmed)) return REDACTED;
  if (!(
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ))
    return redactProse(text, policy, exact);
  let value: unknown;
  try {
    value = losslessJson.parse(trimmed, (_key, node, context) =>
      typeof node === 'number' && context.source !== undefined
        ? losslessJson.rawJSON(context.source)
        : node,
    );
  } catch (error) {
    if (error instanceof RangeError) return JSON.stringify(REDACTED);
    if (error instanceof SyntaxError) return redactProse(text, policy, exact);
    throw error;
  }
  if (depth >= MAX_JSON_DEPTH)
    return JSON.stringify(redactStructuredLeaf(value));
  const { duplicate, knownCoversSensitiveKey, tooDeep, known, unsafeExact } =
    inspectJson(text, value, policy, exact);
  // A known match on the original sensitive key could hide the label from
  // the fallback's safety check even though its value is still present.
  if (tooDeep || (duplicate ? knownCoversSensitiveKey : unsafeExact))
    return JSON.stringify(redactStructuredLeaf(value));
  if (duplicate)
    return redactDuplicateJson(
      text,
      policy,
      depth,
      exact,
      JSON.stringify(redactStructuredLeaf(value)),
    );
  const safe = redactValue(value, policy, depth, known);
  return safe === value ? text : JSON.stringify(safe);
}

export function redactText(
  text: string,
  knownSecrets: readonly string[] = [],
): string {
  return redactTextAt(text, textPolicy(knownSecrets, DATA_IMAGE), 0);
}

/** A separately redacted JSON copy of the adapter body (including toJSON). */
export function redactRequestDiagnostic(
  body: unknown,
  knownSecrets: readonly string[],
): string {
  try {
    const serialized = JSON.stringify(body);
    if (serialized?.startsWith('{') || serialized?.startsWith('['))
      return redactTextAt(
        serialized,
        textPolicy(knownSecrets, TRANSPORT_IMAGE),
        0,
      );
  } catch {
    // Diagnostics cannot publish a raw body or prevent the provider call.
  }
  return JSON.stringify(REDACTED);
}

function isText(part: ModelPart): part is { type: 'text'; text: string } {
  return part.type === 'text';
}

export function messageText(message: ModelMessage): string {
  return message.content
    .filter(isText)
    .map((part) => part.text)
    .join('\n');
}

export interface RedactionResult {
  messages: ModelMessage[];
  droppedImageIds: string[];
  redactionCount: number;
}

/** Page text is observation. A system message carrying it is demoted to user. */
export function redactMessages(
  messages: readonly ModelMessage[],
  approvedImageIds: readonly string[],
  knownSecrets: readonly string[] = [],
): RedactionResult {
  const approved = new Set(approvedImageIds);
  const policy = textPolicy(knownSecrets, DATA_IMAGE);
  const droppedImageIds: string[] = [];
  let redactionCount = 0;
  const next: ModelMessage[] = [];
  for (const message of messages) {
    const content: ModelPart[] = [];
    for (const part of message.content) {
      if (part.type === 'image') {
        if (!approved.has(part.artifactId)) {
          droppedImageIds.push(part.artifactId);
          redactionCount += 1;
          continue;
        }
        content.push(part);
        continue;
      }
      const cleaned = redactTextAt(part.text, policy, 0);
      if (cleaned !== part.text) redactionCount += 1;
      content.push({ type: 'text', text: cleaned });
    }
    if (content.length === 0) continue;
    let role = message.role;
    const text = content
      .filter(isText)
      .map((part) => part.text)
      .join('\n');
    if (role === 'system' && text.includes('PAGE_OBSERVATION:')) {
      role = 'user';
      redactionCount += 1;
    }
    next.push({ role, content: content as ModelMessage['content'] });
  }
  return { messages: next, droppedImageIds, redactionCount };
}

/** Stable fingerprint of the redaction policy for audit records. */
export function redactionPolicyId(): string {
  return createHash('sha256')
    .update(TEXT_KEY)
    .update(BEARER.source)
    .update(JWT.source)
    .digest('hex')
    .slice(0, 16);
}
