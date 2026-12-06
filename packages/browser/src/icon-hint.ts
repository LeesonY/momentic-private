import type { Frame, JSHandle } from 'playwright';
import type { SnapshotNode } from '@localqa/contracts';
import { sanitizeText } from './redaction.js';

export const ICON_HINT_TOOLTIP_MAX_LENGTH = 120;
export const ICON_HINT_TOKEN_MAX_LENGTH = 64;
type HintSource = NonNullable<SnapshotNode['iconHint']>['source'];
type RawHint = { text: string; source: HintSource };

const CREDENTIAL =
  /(?:密码|口令|密钥|凭证|凭据|验证码|令牌|(?<![\w.-])(?:password|passwd|secret|token|api[_ -]?key|authorization|cookie|otp)(?![\w.-]))[\s"'`:=：＝]/giu;
const STOPWORDS = new Set([
  'icon',
  'svg',
  'glyph',
  'iconfont',
  'spin',
  'loading',
  'setting-icon',
]);

function cleanHint(raw: string, redact: (text: string) => string): string {
  const trimmed = sanitizeText(
    redact(raw.replace(/\p{Co}/gu, '').replace(/[\u200B-\u200C\uFEFF]/gu, '')),
  )
    .replace(CREDENTIAL, '[redacted] ')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
    .replace(/\s+/gu, ' ')
    .trim();
  let text = '';
  for (const point of trimmed) {
    text += point;
    if (Array.from(text).length >= ICON_HINT_TOOLTIP_MAX_LENGTH) break;
  }
  return text;
}

export function sanitizeIconHint(
  raw: RawHint | SnapshotNode['iconHint'] | undefined,
  redact: (text: string) => string = (text) => text,
): SnapshotNode['iconHint'] | undefined {
  if (!raw || !['aria', 'component', 'icon-token'].includes(raw.source))
    return undefined;
  let text = cleanHint(raw.text, redact);
  if (raw.source === 'icon-token') {
    text = text.toLowerCase().slice(0, ICON_HINT_TOKEN_MAX_LENGTH);
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(text) || STOPWORDS.has(text))
      return undefined;
  } else if (!/[\p{L}\p{N}]/u.test(text)) return undefined;
  return { text, source: raw.source };
}

export function isNamelessInteractiveControl(
  node: Pick<
    SnapshotNode,
    | 'role'
    | 'name'
    | 'text'
    | 'value'
    | 'inputType'
    | 'activationLabel'
    | 'activationLabels'
    | 'sensitive'
  >,
): boolean {
  if (node.sensitive) return false;
  if (
    ![
      'button',
      'link',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'tab',
      'switch',
    ].includes(node.role) &&
    !['button', 'submit', 'reset', 'image'].includes(node.inputType ?? '')
  )
    return false;
  const visible = (value: string) =>
    value
      .replace(/\p{Co}/gu, '')
      .replace(/\s+/gu, ' ')
      .trim();
  if (/[\p{L}\p{N}]/u.test(visible(node.text))) return false;
  if (node.value && /[\p{L}\p{N}]/u.test(visible(node.value))) return false;
  if (node.activationLabel || node.activationLabels?.length) return false;
  const name = visible(node.name);
  return (
    !name ||
    /^(?:button|link|menuitem|tab|switch)_\d+$/u.test(name) ||
    /^testid_\w+$/u.test(name)
  );
}

/** Serialized into the page Main World; do not close over module bindings. */
export function extractIconHintsInPage(
  input: {
    byNodeId?: Map<string, Element>;
    candidates?: readonly { nodeId: string; element: Element }[];
  },
  nodeIds: readonly string[] = [],
): Record<string, RawHint> {
  const privateSelector =
    '[data-sensitive="true"],input[type="password" i],input[type="hidden" i],[autocomplete="current-password"],[autocomplete="new-password"]';
  const controls =
    'button,a[href],input,select,textarea,[role="button"],[role="link"],[role="menuitem"],[role="tab"]';
  const stopwords = new Set(['icon', 'svg', 'loading', 'setting']);
  const poppers = '.el-popper,[role="tooltip"],.el-tooltip__popper';
  const tooltipSurfaces = '[role="tooltip"],.el-tooltip__popper';
  const nonTooltipContainers =
    '.el-popover,.ant-popover,[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[role="grid"],[role="tree"],[role="region"]';
  // A description that holds controls, options or a panel is content, not a
  // purpose: a popover's column list, a select's dropdown.
  const descriptionBlockers = `${controls},${nonTooltipContainers},[role="option"]`;
  const maxHintSourceChars = 4096;
  // A plain (non-tooltip) description must read as one control's purpose.
  // Same value as ICON_HINT_TOOLTIP_MAX_LENGTH; this runs in the page.
  const maxDescriptionChars = 120;
  const wrapperStop = new Set(
    'toolbar group menu menubar tablist navigation main form'.split(' '),
  );
  const privateElement = (el: Element | null): boolean => {
    if (!el) return true;
    try {
      return (
        el.matches(privateSelector) ||
        !!el.closest(privateSelector) ||
        !!el.querySelector(privateSelector)
      );
    } catch {
      return true;
    }
  };
  const safeQuery = (el: Element, selector: string): Element[] => {
    try {
      return Array.from(el.querySelectorAll(selector));
    } catch {
      return [];
    }
  };
  const clean = (text: string) =>
    text
      .replace(/\p{Co}/gu, '')
      .replace(/[\u200B-\u200C\uFEFF]/gu, '')
      .replace(/\p{Cc}/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  const localText = (el: Element): string =>
    Array.from(el.childNodes)
      .filter((child) => child.nodeType === 3)
      .map((child) => child.nodeValue ?? '')
      .join('');
  const loneWrapper = (el: Element): Element[] => {
    const result: Element[] = [];
    let parent = el.parentElement;
    for (let i = 0; parent && i < 2; i++, parent = parent.parentElement) {
      const role = (parent.getAttribute('role') ?? '').toLowerCase();
      if (wrapperStop.has(role)) break;
      if (
        privateElement(parent) ||
        /[\p{L}\p{N}]/u.test(clean(localText(parent)))
      )
        break;
      const other = safeQuery(parent, controls).some(
        (x) => x !== el && !x.contains(el) && !el.contains(x),
      );
      if (other) break;
      result.push(parent);
    }
    return result;
  };
  const componentText = (
    trigger: Element,
    target: Element,
    wrappers: Element[],
  ): { text: string; owner: object; fragment: boolean } | undefined => {
    const record = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === 'object'
        ? (value as Record<string, unknown>)
        : undefined;
    const own = (object: unknown, key: string): unknown => {
      if (!object || typeof object !== 'object') return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      return descriptor && 'value' in descriptor ? descriptor.value : undefined;
    };
    let vue2 = own(trigger, '__vue__');
    const vue2Seen = new Set<unknown>();
    for (
      let depth = 0;
      vue2 && typeof vue2 === 'object' && depth < 12;
      depth++
    ) {
      if (vue2Seen.has(vue2)) break;
      vue2Seen.add(vue2);
      const options = own(vue2, '$options');
      const optionsName = String(
        own(options, 'name') ?? own(options, '_componentTag') ?? '',
      );
      const propsData = own(options, '$propsData') ?? own(options, 'propsData');
      const vmProps = own(vue2, '$props');
      if (
        /tooltip$/iu.test(optionsName) &&
        own(propsData, 'disabled') !== true &&
        own(vmProps, 'disabled') !== true &&
        own(propsData, 'rawContent') !== true &&
        own(vmProps, 'rawContent') !== true
      ) {
        const content =
          own(propsData, 'content') ??
          own(vmProps, 'content') ??
          own(propsData, 'title') ??
          own(vmProps, 'title');
        if (
          typeof content === 'string' &&
          content.length <= maxHintSourceChars &&
          /[\p{L}\p{N}]/u.test(clean(content))
        ) {
          const root = own(vue2, '$el');
          const host =
            root && typeof root === 'object' && (root as Node).nodeType === 1
              ? (root as Element)
              : undefined;
          const hostControls = host
            ? [
                ...(host.matches(controls) ? [host] : []),
                ...safeQuery(host, controls),
              ]
            : [];
          const relatedControls = hostControls.filter(
            (control) =>
              control === target ||
              control.contains(target) ||
              target.contains(control),
          );
          const otherControls = hostControls.some(
            (control) =>
              control !== target &&
              !control.contains(target) &&
              !target.contains(control),
          );
          if (!host || (relatedControls.length > 0 && !otherControls))
            return { text: clean(content), owner: vue2, fragment: !host };
        }
      }
      vue2 = own(vue2, '$parent');
    }
    const componentRoot = (element: Element) => {
      const vnode = own(element, '__vnode');
      return [own(element, '__vueParentComponent'), own(vnode, 'component')];
    };
    const roots = [
      ...componentRoot(trigger),
      ...wrappers.flatMap(componentRoot),
    ];
    for (const root of roots) {
      const seen = new Set<unknown>();
      let cur = root;
      for (
        let depth = 0;
        cur && typeof cur === 'object' && depth < 12;
        depth++
      ) {
        if (seen.has(cur)) break;
        seen.add(cur);
        const inst = record(cur)!;
        const type = record(own(inst, 'type'));
        const name = String(own(type, 'name') ?? own(type, '__name') ?? '');
        const vnode = record(own(inst, 'vnode'));
        const props = record(own(vnode, 'props'));
        const values = record(own(inst, 'props'));
        if (
          /tooltip$/iu.test(name) &&
          props?.disabled !== true &&
          values?.disabled !== true &&
          props?.rawContent !== true &&
          values?.rawContent !== true
        ) {
          const raw =
            props?.content ?? values?.content ?? props?.title ?? values?.title;
          const html =
            props?.rawContent === true || values?.rawContent === true;
          if (
            typeof raw === 'string' &&
            raw.length <= maxHintSourceChars &&
            !(html && /<[a-z!/][^>]*>/iu.test(raw)) &&
            /[\p{L}\p{N}]/u.test(clean(raw))
          ) {
            const subTree = own(inst, 'subTree');
            const rawHost = own(subTree, 'el');
            const host =
              rawHost &&
              typeof rawHost === 'object' &&
              (rawHost as Node).nodeType === 1
                ? (rawHost as Element)
                : undefined;
            if (host) {
              const hostControls = [
                ...(host.matches(controls) ? [host] : []),
                ...safeQuery(host, controls),
              ];
              const relatedControls = hostControls.filter(
                (control) =>
                  control === target ||
                  control.contains(target) ||
                  target.contains(control),
              );
              const otherControls = hostControls.some(
                (control) =>
                  control !== target &&
                  !control.contains(target) &&
                  !target.contains(control),
              );
              if (relatedControls.length > 0 && !otherControls)
                return { text: clean(raw), owner: cur, fragment: false };
            } else {
              // Vue can expose a Comment/Fragment for a closed tooltip. Defer
              // accepting it until the candidate set proves this component
              // instance is not shared across multiple controls.
              return { text: clean(raw), owner: cur, fragment: true };
            }
          }
        }
        const rawHost = own(own(inst, 'subTree'), 'el');
        const host =
          rawHost &&
          typeof rawHost === 'object' &&
          (rawHost as Node).nodeType === 1
            ? (rawHost as Element)
            : undefined;
        if (
          host &&
          !/tooltip|popper|popover|teleport/iu.test(name) &&
          safeQuery(host, controls).filter(
            (x) => x !== target && !x.contains(target) && !target.contains(x),
          ).length
        )
          break;
        cur = own(inst, 'parent');
      }
    }
    return undefined;
  };
  const iconToken = (el: Element): string => {
    for (const item of [
      el,
      ...safeQuery(el, 'use,[data-icon],i,svg,span').slice(0, 24),
    ]) {
      if (privateElement(item)) continue;
      const href =
        item.getAttribute('href') || item.getAttribute('xlink:href') || '';
      const data = item.getAttribute('data-icon') || '';
      const classes = item.getAttribute('class') || '';
      const direct = data || href;
      if (direct) {
        for (const part of direct.split(/[\s#]/u).filter(Boolean)) {
          const token = part
            .replace(/\.svg$/iu, '')
            .replace(/^(?:fc-icon-|el-icon-|anticon-|icon-)/iu, '')
            .toLowerCase();
          if (
            /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(token) &&
            !stopwords.has(token)
          )
            return token;
        }
      }
      for (const cls of classes.split(/\s+/u)) {
        const match =
          /^(?:fc-icon|el-icon|anticon|icon|ico)-([a-z0-9][a-z0-9_-]{0,63})$/iu.exec(
            cls,
          );
        const token = match?.[1]?.toLowerCase();
        if (token && !stopwords.has(token)) return token;
      }
    }
    return '';
  };
  const paginationHint = (el: Element): string => {
    const directTokens = (el.getAttribute('class') ?? '')
      .toLowerCase()
      .split(/\s+/u)
      .filter(Boolean);
    if (
      directTokens.includes('btn-prev') ||
      directTokens.includes('el-pagination__prev')
    )
      return '上一页';
    if (
      directTokens.includes('btn-next') ||
      directTokens.includes('el-pagination__next')
    )
      return '下一页';
    const inPagination = Boolean(
      el.closest(
        '.el-pagination,.ant-pagination,.pagination,[role="navigation"]',
      ),
    );
    if (!inPagination) return '';
    for (const node of [el, ...loneWrapper(el)]) {
      const tokens = (node.getAttribute('class') ?? '')
        .toLowerCase()
        .split(/\s+/u)
        .filter(Boolean);
      if (
        tokens.some((token) =>
          /^(?:btn-prev|ant-pagination-prev|pagination-prev|page-prev|prev-page)$/u.test(
            token,
          ),
        )
      )
        return '上一页';
      if (
        tokens.some((token) =>
          /^(?:btn-next|ant-pagination-next|pagination-next|page-next|next-page)$/u.test(
            token,
          ),
        )
      )
        return '下一页';
    }
    return '';
  };
  const candidates =
    input.candidates ??
    nodeIds
      .map((nodeId) => ({
        nodeId,
        element: input.byNodeId?.get(nodeId),
      }))
      .filter(
        (candidate): candidate is { nodeId: string; element: Element } =>
          !!candidate.element,
      );
  const componentHints = new Map<
    string,
    { text: string; owner: object; fragment: boolean }
  >();
  const fragmentOwners = new Map<object, number>();
  for (const { nodeId, element } of candidates) {
    if (!element || privateElement(element)) continue;
    const hint = componentText(element, element, [
      element,
      ...loneWrapper(element),
    ]);
    if (!hint) continue;
    componentHints.set(nodeId, hint);
    if (hint.fragment)
      fragmentOwners.set(hint.owner, (fragmentOwners.get(hint.owner) ?? 0) + 1);
  }
  const out: Record<string, RawHint> = {};
  for (const { nodeId: id, element: el } of candidates) {
    if (!el || privateElement(el)) continue;
    const triggers = [el, ...loneWrapper(el)];
    let found = '';
    let source: HintSource = 'aria';
    for (const attr of ['aria-describedby', 'aria-details']) {
      for (const trigger of triggers) {
        const root = trigger.getRootNode() as Document | ShadowRoot;
        for (const key of (trigger.getAttribute(attr) ?? '')
          .split(/\s+/u)
          .filter(Boolean)) {
          const target =
            typeof root.getElementById === 'function'
              ? root.getElementById(key)
              : trigger.ownerDocument.getElementById(key);
          if (
            !target ||
            privateElement(target) ||
            target.closest(nonTooltipContainers) ||
            safeQuery(target, descriptionBlockers).length > 0
          )
            continue;
          const tooltipOwner = target.closest(tooltipSurfaces);
          if (
            tooltipOwner &&
            (privateElement(tooltipOwner) ||
              safeQuery(tooltipOwner, controls).length > 0)
          )
            continue;
          const rawText = target.textContent ?? '';
          const sourceLimit = tooltipOwner
            ? maxHintSourceChars
            : maxDescriptionChars;
          if (rawText.replace(/\s+/gu, ' ').trim().length <= sourceLimit)
            found = clean(rawText);
          if (!found && target.parentElement) {
            const popper = target.parentElement.closest(poppers);
            const ids = popper ? safeQuery(popper, '[role="tooltip"][id]') : [];
            if (
              popper &&
              !popper.closest(nonTooltipContainers) &&
              safeQuery(popper, controls).length === 0 &&
              ids.length <= 1 &&
              ids.every((x) => x.id === key) &&
              !/^el-popper-container/iu.test(popper.id) &&
              !privateElement(popper)
            ) {
              const popperText = popper.textContent ?? '';
              if (popperText.length <= maxHintSourceChars)
                found = clean(popperText);
            }
          }
          if (found) break;
        }
        if (found) break;
      }
      if (found) break;
    }
    if (!found) {
      const component = componentHints.get(id);
      if (
        component &&
        (!component.fragment || fragmentOwners.get(component.owner) === 1)
      ) {
        found = component.text;
        source = 'component';
      }
    }
    if (!found) {
      const pager = paginationHint(el);
      if (pager) {
        found = pager;
        source = 'component';
      }
    }
    if (found) out[id] = { text: found, source };
    else {
      const token = iconToken(el);
      if (token) out[id] = { text: token, source: 'icon-token' };
    }
  }
  return out;
}

export async function extractFrameIconHints(
  frame: Frame,
  registry: JSHandle<{ byNodeId: Map<string, Element> }>,
  nodeIds: readonly string[],
  redact?: (text: string) => string,
): Promise<Map<string, SnapshotNode['iconHint']>> {
  const result = new Map<string, SnapshotNode['iconHint']>();
  if (!nodeIds.length) return result;
  // Resolve the candidate handles from the registry, then explicitly evaluate
  // the read-only helper via Frame.evaluate (Playwright's Main World). Page
  // expandos such as Vue's __vueParentComponent are not visible in utility
  // worlds. No node is hovered, clicked, mutated, or passed to page code.
  const array = await registry.evaluateHandle(
    (value, ids) => ids.map((id) => value.byNodeId.get(id) ?? null),
    nodeIds,
  );
  const properties = await array.getProperties();
  try {
    const candidates = nodeIds.flatMap((nodeId, index) => {
      const element = properties.get(String(index))?.asElement();
      return element ? [{ nodeId, element }] : [];
    });
    const raw = await frame.evaluate(extractIconHintsInPage, { candidates });
    for (const id of nodeIds) {
      const hint = sanitizeIconHint(raw[id], redact);
      if (hint) result.set(id, hint);
    }
  } finally {
    await Promise.allSettled(
      [...properties.values()].map((handle) => handle.dispose()),
    );
    await array.dispose();
  }
  return result;
}
