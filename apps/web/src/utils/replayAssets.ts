/**
 * Pointing a recording's images, fonts and stylesheets at the copies saved
 * with it.
 *
 * rrweb keeps the page's own URLs (absolute, on the target). The replay iframe
 * inherits LocalQA's CSP ('self' only), and cross-origin fonts also need CORS
 * the target does not send, so those URLs render as broken images and empty
 * icon glyphs. The worker saved every image/font/stylesheet the page loaded;
 * its `rrweb_assets` manifest maps each URL to a content hash this app serves.
 * Before the replayer sees the events, every place a URL can live is rewritten:
 * element attributes, inline styles, inlined stylesheet text, CSS rules added
 * later, and stylesheets rrweb could not inline (their saved text is inlined
 * here). A URL without a saved copy is left as it was.
 */

export interface ReplayAssetEntry {
  url: string;
  sha256: string;
  mediaType: string;
  bytes: number;
}

/** The saved copy of a recorded URL, or null when there is none. */
export type AssetLookup = (url: string) => string | null;

const normalizeUrl = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
};

/**
 * Look a URL up exactly, then normalized (rrweb joins CSS paths itself, so
 * encoding can differ from the request URL); the fragment is kept.
 */
export function assetLookup(
  manifest: readonly ReplayAssetEntry[],
  assetUrl: (entry: ReplayAssetEntry) => string,
): AssetLookup {
  const targets = new Map<string, string>();
  for (const entry of manifest) {
    const target = assetUrl(entry);
    if (!targets.has(entry.url)) targets.set(entry.url, target);
    const normalized = normalizeUrl(entry.url);
    if (normalized && !targets.has(normalized)) targets.set(normalized, target);
  }
  return (raw) => {
    if (!raw || !/^https?:\/\//i.test(raw)) return null;
    const hashAt = raw.indexOf('#');
    const base = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
    const fragment = hashAt >= 0 ? raw.slice(hashAt) : '';
    const hit = targets.get(base) ?? targets.get(normalizeUrl(base) ?? '');
    return hit ? `${hit}${fragment}` : null;
  };
}

const CSS_URL = /url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi;

/**
 * Rewrite `url(...)` in CSS text. Relative URLs are resolved against `base`
 * first (a stylesheet's own URL); recorded CSS is already absolute.
 */
export function rewriteCssUrls(
  css: string,
  lookup: AssetLookup,
  base?: string,
): string {
  if (!css.includes('url(')) return css;
  return css.replace(CSS_URL, (whole, _quote: string, url: string) => {
    const trimmed = url.trim();
    if (!trimmed || /^(data|blob):/i.test(trimmed)) return whole;
    let absolute = trimmed;
    if (base) {
      try {
        absolute = new URL(trimmed, base).href;
      } catch {
        return whole;
      }
    }
    const target = lookup(absolute);
    return target ? `url("${target}")` : whole;
  });
}

/** `a.png 1x, b.png 2x` with each candidate's URL rewritten. */
export function rewriteSrcset(srcset: string, lookup: AssetLookup): string {
  return srcset
    .split(',')
    .map((candidate) => {
      const match = /^(\s*)(\S+)(.*)$/s.exec(candidate);
      if (!match) return candidate;
      const target = lookup(match[2]!);
      return target ? `${match[1]}${target}${match[3]}` : candidate;
    })
    .join(',');
}

type Attributes = Record<string, unknown>;

interface SerializedNode {
  type?: number;
  id?: number;
  tagName?: string;
  attributes?: Attributes;
  childNodes?: SerializedNode[];
  textContent?: string;
  isStyle?: boolean;
}

// rrweb NodeType / EventType / IncrementalSource values (rrweb 2.x).
const NODE_ELEMENT = 2;
const NODE_TEXT = 3;
const EVENT_FULL_SNAPSHOT = 2;
const EVENT_INCREMENTAL = 3;
const SOURCE_MUTATION = 0;
const SOURCE_STYLE_SHEET_RULE = 8;
const SOURCE_STYLE_DECLARATION = 13;
const SOURCE_ADOPTED_STYLE_SHEET = 15;

const URL_ATTRIBUTES = new Set(['src', 'poster', 'background']);
const HREF_TAGS = new Set(['link', 'image', 'use']);

const isStylesheetLink = (tagName: string, attributes: Attributes): boolean =>
  tagName === 'link' &&
  typeof attributes.rel === 'string' &&
  attributes.rel.toLowerCase().split(/\s+/).includes('stylesheet');

export interface RewriteStats {
  /** Attribute values and CSS texts that now point at a saved copy. */
  rewritten: number;
  /** Stylesheet links rrweb could not inline, inlined from the saved copy. */
  inlined: number;
}

/**
 * Links rrweb left as `<link href>` (no `_cssText`) whose stylesheet was
 * saved: their text has to be fetched and inlined before replay.
 */
export function stylesheetsToInline(
  events: readonly unknown[],
  lookup: AssetLookup,
): string[] {
  const found = new Set<string>();
  const visit = (node: SerializedNode | undefined): void => {
    if (!node || typeof node !== 'object') return;
    if (node.type === NODE_ELEMENT && node.attributes) {
      const href = node.attributes.href;
      if (
        isStylesheetLink(String(node.tagName ?? ''), node.attributes) &&
        typeof node.attributes._cssText !== 'string' &&
        typeof href === 'string' &&
        lookup(href)
      )
        found.add(href);
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  for (const event of events as Array<{ type?: number; data?: never }>) {
    const data = event?.data as
      | {
          node?: SerializedNode;
          source?: number;
          adds?: Array<{ node?: SerializedNode }>;
        }
      | undefined;
    if (!data) continue;
    if (event.type === EVENT_FULL_SNAPSHOT) visit(data.node);
    else if (
      event.type === EVENT_INCREMENTAL &&
      data.source === SOURCE_MUTATION
    )
      for (const add of data.adds ?? []) visit(add.node);
  }
  return [...found];
}

/**
 * Rewrite asset URLs in place (the events were just parsed for this player).
 * `stylesheetText` holds the saved text of links listed by
 * {@link stylesheetsToInline}, keyed by their recorded href.
 */
export function rewriteReplayAssets(
  events: unknown[],
  lookup: AssetLookup,
  stylesheetText: ReadonlyMap<string, string> = new Map(),
): RewriteStats {
  const stats: RewriteStats = { rewritten: 0, inlined: 0 };
  const styleTextIds = new Set<number>();
  const css = (text: string, base?: string): string => {
    const next = rewriteCssUrls(text, lookup, base);
    if (next !== text) stats.rewritten += 1;
    return next;
  };

  const rewriteAttributes = (tagName: string, attributes: Attributes): void => {
    for (const [name, value] of Object.entries(attributes)) {
      if (typeof value !== 'string') continue;
      let next = value;
      if (URL_ATTRIBUTES.has(name)) next = lookup(value) ?? value;
      else if (name === 'srcset') next = rewriteSrcset(value, lookup);
      else if (
        (name === 'href' || name === 'xlink:href') &&
        HREF_TAGS.has(tagName) &&
        !isStylesheetLink(tagName, attributes)
      )
        next = lookup(value) ?? value;
      else if (name === 'style' || name === '_cssText') {
        attributes[name] = css(value);
        continue;
      }
      if (next !== value) {
        attributes[name] = next;
        stats.rewritten += 1;
      }
    }
    if (
      isStylesheetLink(tagName, attributes) &&
      typeof attributes._cssText !== 'string' &&
      typeof attributes.href === 'string'
    ) {
      const text = stylesheetText.get(attributes.href);
      if (text !== undefined) {
        attributes._cssText = rewriteCssUrls(text, lookup, attributes.href);
        stats.inlined += 1;
      }
    }
  };

  const visit = (node: SerializedNode | undefined, inStyle: boolean): void => {
    if (!node || typeof node !== 'object') return;
    if (node.type === NODE_ELEMENT) {
      const tagName = String(node.tagName ?? '').toLowerCase();
      if (node.attributes) rewriteAttributes(tagName, node.attributes);
      for (const child of node.childNodes ?? [])
        visit(child, tagName === 'style');
      return;
    }
    if (node.type === NODE_TEXT && (inStyle || node.isStyle)) {
      if (typeof node.id === 'number') styleTextIds.add(node.id);
      if (typeof node.textContent === 'string')
        node.textContent = css(node.textContent);
      return;
    }
    for (const child of node.childNodes ?? []) visit(child, false);
  };

  // An attribute mutation names a node by id; remember element tags so an
  // href/src change is rewritten with the right rules.
  const tagById = new Map<number, string>();
  const remember = (node: SerializedNode | undefined): void => {
    if (!node || typeof node !== 'object') return;
    if (node.type === NODE_ELEMENT && typeof node.id === 'number')
      tagById.set(node.id, String(node.tagName ?? '').toLowerCase());
    for (const child of node.childNodes ?? []) remember(child);
  };

  for (const event of events as Array<{ type?: number; data?: unknown }>) {
    if (!event || typeof event !== 'object') continue;
    const data = event.data as Record<string, unknown> | undefined;
    if (!data) continue;
    if (event.type === EVENT_FULL_SNAPSHOT) {
      remember(data.node as SerializedNode);
      visit(data.node as SerializedNode, false);
      continue;
    }
    if (event.type !== EVENT_INCREMENTAL) continue;
    switch (data.source) {
      case SOURCE_MUTATION: {
        const parentTag = (id: unknown) =>
          typeof id === 'number' ? tagById.get(id) : undefined;
        for (const add of (data.adds as Array<{
          parentId?: number;
          node?: SerializedNode;
        }>) ?? []) {
          remember(add.node);
          visit(add.node, parentTag(add.parentId) === 'style');
        }
        for (const change of (data.attributes as Array<{
          id?: number;
          attributes?: Attributes;
        }>) ?? []) {
          if (!change.attributes) continue;
          const tagName =
            typeof change.id === 'number' ? (tagById.get(change.id) ?? '') : '';
          // A style attribute diff is an object of property → value.
          const style = change.attributes.style;
          if (style && typeof style === 'object')
            for (const [property, value] of Object.entries(
              style as Record<string, unknown>,
            )) {
              if (typeof value === 'string')
                (style as Record<string, unknown>)[property] = css(value);
              else if (Array.isArray(value) && typeof value[0] === 'string')
                value[0] = css(value[0]);
            }
          rewriteAttributes(tagName, change.attributes);
        }
        for (const text of (data.texts as Array<{
          id?: number;
          value?: unknown;
        }>) ?? [])
          if (
            typeof text.id === 'number' &&
            styleTextIds.has(text.id) &&
            typeof text.value === 'string'
          )
            text.value = css(text.value);
        break;
      }
      case SOURCE_STYLE_SHEET_RULE: {
        for (const add of (data.adds as Array<{ rule?: unknown }>) ?? [])
          if (typeof add.rule === 'string') add.rule = css(add.rule);
        if (typeof data.replace === 'string') data.replace = css(data.replace);
        if (typeof data.replaceSync === 'string')
          data.replaceSync = css(data.replaceSync);
        break;
      }
      case SOURCE_STYLE_DECLARATION: {
        const set = data.set as { value?: unknown } | undefined;
        if (set && typeof set.value === 'string') set.value = css(set.value);
        break;
      }
      case SOURCE_ADOPTED_STYLE_SHEET: {
        for (const sheet of (data.styles as Array<{
          rules?: Array<{ rule?: unknown }>;
        }>) ?? [])
          for (const rule of sheet.rules ?? [])
            if (typeof rule.rule === 'string') rule.rule = css(rule.rule);
        break;
      }
      default:
        break;
    }
  }
  return stats;
}
