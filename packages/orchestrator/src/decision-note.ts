import { sanitizeText } from '@localqa/browser';
import { redactText } from '@localqa/model-gateway';

// Scan prose before the generic key=value scrubbers can leave a quoted tail,
// but give complete JSON precedence over any labels inside it.
const LOCAL_CREDENTIAL_LABEL =
  /访问凭证|登录凭证|认证凭证|凭证|凭据|密码|口令|密钥|验证码|令牌/u;
const WRITE_VALUE_LABEL = new RegExp(
  String.raw`(?:(?<![\w.-])(?<key>[a-z][\w.-]{0,63}|(?:api|access|refresh|private) (?:key|token))|(?<label>${LOCAL_CREDENTIAL_LABEL.source}))["'”’]?[^\S\n\r]*[:：=＝][^\S\n\r]*`,
  'giu',
);
const WRITE_SPAN = new RegExp(`${WRITE_VALUE_LABEL.source}|[\\[{]`, 'giu');
const LOCAL_JSON_KEY = new RegExp(`(?:${LOCAL_CREDENTIAL_LABEL.source})$`, 'u');
const QUOTE_END: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  '`': '`',
  '“': '”',
  '‘': '’',
  '「': '」',
  '『': '』',
  '＂': '＂',
  '＇': '＇',
};

const REDACTED_VALUE = '[redacted]';
const LEGACY_QUOTE_TAIL =
  /^(?=[^\S\n\r]|[,;&)\]}<>”’」』])[^“‘「『”’」』\r\n]*([”’」』]|$)/u;
const REDACTION_PROBE = 'localqaWriteKeyProbe';
const scrubFreeText = (value: string) => redactText(sanitizeText(value));

// Probe the existing structured/key-value matchers using an inert value, not
// input. This keeps their sensitive key set in one place.
const isSharedCredentialKey = (key: string) =>
  !redactText(JSON.stringify({ [key]: REDACTION_PROBE })).includes(
    REDACTION_PROBE,
  ) || !redactText(`${key}: ${REDACTION_PROBE}`).includes(REDACTION_PROBE);

function isCredentialLabel(match: RegExpExecArray | null): boolean {
  const { key, label } = match?.groups ?? {};
  return Boolean(label || (key && isSharedCredentialKey(key)));
}

function readJsonSpan(value: string, start: number, lastClose: number) {
  if (value[start] !== '{' && value[start] !== '[') return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i <= lastClose; i++) {
    const char = value[i];
    if (inString && char === '\\') i++;
    else if (char === '"') inString = !inString;
    else if (!inString && (char === '{' || char === '[')) depth++;
    else if (!inString && (char === '}' || char === ']') && --depth === 0) {
      const end = i + 1;
      try {
        // Parsing verifies the bracket types and rejects prose with brackets.
        return { end, parsed: JSON.parse(value.slice(start, end)) as unknown };
      } catch {
        return null;
      }
    }
  }
  return null;
}

// Keep shared key detection and the array marker shape, but scrub the
// prose inside strings separately instead of applying text regexes to JSON.
function scrubJsonSpan(parsed: unknown): string {
  try {
    return JSON.stringify(parsed, (_key, member: unknown) => {
      if (typeof member === 'string')
        return scrubWriteCredentials(member, false);
      if (!member || typeof member !== 'object' || Array.isArray(member))
        return member;
      return Object.fromEntries(
        Object.entries(member).map(([key, child]: [string, unknown]) => {
          const safeKey = scrubWriteCredentials(key, false);
          if (!LOCAL_JSON_KEY.test(key) && !isSharedCredentialKey(key))
            return [safeKey, child];
          if (Array.isArray(child))
            return [safeKey, child.length ? [REDACTED_VALUE] : []];
          return [safeKey, REDACTED_VALUE];
        }),
      );
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // Do not fall back to publishing the contents of an overly deep value.
    return REDACTED_VALUE;
  }
}

function scrubWriteCredentials(value: string, legacyCapped: boolean): string {
  const spans = new RegExp(WRITE_SPAN);
  const nextLabel = new RegExp(WRITE_VALUE_LABEL, 'iuy');
  const lastClose = Math.max(value.lastIndexOf('}'), value.lastIndexOf(']'));
  let safe = '';
  let from = 0;
  for (let match = spans.exec(value); match; match = spans.exec(value)) {
    const json = readJsonSpan(value, match.index, lastClose);
    if (json) {
      safe += scrubFreeText(value.slice(from, match.index));
      safe += scrubJsonSpan(json.parsed);
      from = spans.lastIndex = json.end;
      continue;
    }
    if (!isCredentialLabel(match)) continue;
    const labelEnd = spans.lastIndex;
    // For an empty label, take the first nonblank value line, unless it is
    // another credential label that must be processed in its own right.
    const next =
      labelEnd + (/^\s*/u.exec(value.slice(labelEnd))?.[0].length ?? 0);
    const nextQuote = QUOTE_END[value[next] ?? ''];
    nextLabel.lastIndex = next + (nextQuote ? 1 : 0);
    const following = next > labelEnd ? nextLabel.exec(value) : null;
    const nextName = following?.groups?.key ?? following?.groups?.label ?? '';
    const anotherLabel =
      isCredentialLabel(following) &&
      (!nextQuote || value[next + 1 + nextName.length] === nextQuote);
    const start = next < value.length && !anotherLabel ? next : labelEnd;
    const before = from;
    let replacement = REDACTED_VALUE;
    const closer = QUOTE_END[value[start] ?? ''];
    if (value.startsWith(REDACTED_VALUE, start)) {
      from = start + REDACTED_VALUE.length;
      // v5 could consume the opening quote and stop at a space, comma,
      // etc. Recover the tail up to its orphan closer. If the old cap cut
      // that closer, the ambiguous terminal suffix is not safe to publish.
      const tail = LEGACY_QUOTE_TAIL.exec(value.slice(from));
      if (
        tail &&
        (tail[1] || (legacyCapped && from + tail[0].length === value.length))
      )
        from += tail[0].length;
    } else if (closer) {
      // A malformed/unclosed quote is not proof that its tail is public.
      from = value.length;
      for (let i = start + 1; i < value.length; i++) {
        if (value[i] === '\\') i++;
        else if (value[i] === closer) {
          from = i + 1;
          replacement = `${value[start]}${REDACTED_VALUE}${closer}`;
          break;
        }
      }
    } else {
      // An unquoted credential can contain spaces. If it is a complete JSON
      // value, also consume its internal lines before finding the line end.
      const line = readJsonSpan(value, start, lastClose)?.end ?? start;
      const eol = value.slice(line).search(/[\r\n]/u);
      from = eol < 0 ? value.length : line + eol;
    }
    // Isolate the sanitized span from the general header/key=value pass,
    // whose loose syntax would otherwise eat the following public prose.
    safe += scrubFreeText(value.slice(before, match.index));
    safe += value.slice(match.index, start) + replacement;
    spans.lastIndex = from;
  }
  return safe + scrubFreeText(value.slice(from));
}

/** Write-guard diagnostics and conclusions: redact first, then normalize for
 * PostgreSQL JSONB and count Unicode code points (never split a surrogate). */
export function safeWriteText(
  value: string,
  max: number,
  recoverCappedTail = false,
): string {
  const safe = scrubWriteCredentials(
    value,
    recoverCappedTail &&
      value.length >= max &&
      Array.from(value).length === max,
  )
    .replaceAll('\0', '\uFFFD')
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  return Array.from(safe).slice(0, max).join('');
}

/** Legacy refusal label helper. New explorer handoffs carry no label at all. */
export function redactWriteControlLabel(
  value: string | null,
  max: number,
): string | null {
  if (typeof value !== 'string') return null;
  const safe = safeWriteText(value, Infinity).replace(/\s+/g, ' ').trim();
  return Array.from(safe).slice(0, max).join('') || null;
}

/** Stored annotations are public evidence, never private reasoning or raw
 * model output. Fail closed on any saved credential match, before truncating:
 * a credential in the dropped tail must discard the entire annotation too. */
export function cleanDecisionNote(
  value: unknown,
  savedValues: readonly string[],
): string | null {
  if (typeof value !== 'string') return null;
  if (savedValues.some((secret) => secret.length > 0 && value.includes(secret)))
    return null;
  const sanitized = sanitizeText(value).replace(/\s+/g, ' ').trim();
  if (
    savedValues.some(
      (secret) => secret.length > 0 && sanitized.includes(secret),
    )
  )
    return null;
  const note = Array.from(sanitized).slice(0, 300).join('');
  return note || null;
}
