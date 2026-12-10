import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle } from 'playwright';
import { STABLE_REASON_CODES as CODE, type StableReasonCode } from './types.js';

type DomElement = HTMLElement | SVGElement;
type Handle = ElementHandle<DomElement>;
type ClickTarget = {
  role: string;
  name: string;
  text: string;
};
type ClickPhase = 'open' | 'choose' | 'expand';
type OptionLookup =
  | { kind: 'found'; element: DomElement; label?: string; row?: DomElement }
  | {
      kind: 'expand_branch';
      element: DomElement;
      label: string;
      isFinalSegment: boolean;
      alreadyExpanded: boolean;
      branchMenuIndex: number;
      branchPath: string;
    }
  | {
      kind:
        | 'no_popup'
        | 'no_option'
        | 'multiple'
        | 'popup_ambiguous'
        | 'option_ambiguous'
        | 'stale'
        | 'scan_limit'
        | 'disabled';
      element: null;
    };
type ActivationCheck =
  | { kind: 'safe'; target: ClickTarget }
  | {
      kind:
        | 'unsafe'
        | 'disabled'
        | 'no_change'
        | 'scan_limit'
        | 'stale'
        | 'popup_ambiguous'
        | 'option_ambiguous';
    };
type ActivationFailure = Exclude<ActivationCheck['kind'], 'safe'>;
type VirtualScrollStep = {
  scrollable: boolean;
  moved: boolean;
  done: boolean;
  steps: number;
};

/** Runs in the pinned trigger's document. No selectors or JS from the model:
 * only a literal label. Keep the DOM references in a private Playwright handle
 * instead of marking the page, scanning other frames, or using a loose click. */
export function createCustomSelectProbe(approved: DomElement, value: string) {
  const doc = approved.ownerDocument;
  const view = doc.defaultView;
  if (!view || approved.getRootNode() !== doc) return null;
  const win = view;
  const documentUrl = doc.URL;
  const parseSameOriginBase = (rawUrl: string): string | null => {
    try {
      const parsed = new URL(rawUrl);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return null;
    }
  };
  const initialBaseUrl = parseSameOriginBase(documentUrl);
  const sameDocumentUrl = (allowSameOriginQueryChange: boolean) => {
    if (doc.URL === documentUrl) return true;
    if (!allowSameOriginQueryChange || !initialBaseUrl) return false;
    return parseSameOriginBase(doc.URL) === initialBaseUrl;
  };
  const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
  const canonicalize = (text: string) =>
    normalize(text)
      .replace(/([0-9A-Za-z])\s+([\u4e00-\u9fff])/gu, '$1$2')
      .replace(/([\u4e00-\u9fff])\s+([0-9A-Za-z])/gu, '$1$2')
      .replace(/\s*\/\s*/gu, '/');
  const wanted = normalize(value);
  const wantedCanonical = canonicalize(wanted);
  const textOf = (element: Element) =>
    normalize((element as HTMLElement).innerText ?? element.textContent ?? '');
  const visible = (node: Element) => {
    const rect = node.getBoundingClientRect();
    if (
      !node.isConnected ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      node.closest('[hidden], [inert], .ant-select-dropdown-hidden') ||
      win.getComputedStyle(node).visibility !== 'visible'
    )
      return false;
    // A portalled dropdown may keep layout through a fade/transition. A
    // label with pointer-events:none, by contrast, is still readable.
    for (
      let ancestor: Element | null = node;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      const style = win.getComputedStyle(ancestor);
      if (
        style.display === 'none' ||
        style.opacity === '0' ||
        ancestor.getAttribute('aria-hidden') === 'true'
      )
        return false;
    }
    return true;
  };
  const textExcluding = (root: Element, excludeSelector: string): string => {
    if (!root.querySelector(excludeSelector)) return textOf(root);
    const parts: string[] = [];
    const walk = (node: Element) => {
      if ('childNodes' in node && node.childNodes) {
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 3) {
            const raw = child.nodeValue ?? '';
            if (raw.trim()) parts.push(raw);
          } else if (child.nodeType === 1) {
            const el = child as Element;
            if (el.matches(excludeSelector) || !visible(el)) continue;
            if (!el.querySelector(excludeSelector)) {
              const t = textOf(el);
              if (t) parts.push(t);
            } else {
              walk(el);
            }
          }
        }
        return;
      }
      const light = node as Element & { label?: string; children?: Element[] };
      if (light.label) parts.push(light.label);
      for (const child of Array.from(light.children ?? [])) {
        if (child.matches(excludeSelector) || !visible(child)) continue;
        walk(child);
      }
    };
    walk(root);
    return normalize(parts.join(' '));
  };
  const one = (root: Element, selector: string) => {
    const all = root.querySelectorAll<DomElement>(selector);
    return all.length === 1 ? all[0]! : null;
  };

  const STANDARD_OPTION_SELECTOR =
    '[role="option"], .el-select-dropdown__item, .el-select-dropdown__option-item, .ant-select-item-option, .ant-select-dropdown-menu-item';
  const STANDALONE_OPTION_SELECTOR =
    '[role="option"], [role="menuitem"], [role="menuitemradio"], .el-cascader-node, .el-select-dropdown__item, .el-select-dropdown__option-item, .ant-select-item-option, .ant-select-dropdown-menu-item';
  if (approved.closest('.ant-select-clear, .el-tag__close, .el-input__clear'))
    return null;
  if (approved.closest(STANDALONE_OPTION_SELECTOR)) return null;
  if (approved.closest('.ant-cascader, .el-tree-select')) return null;
  const elCascader = approved.closest('.el-cascader');
  const searchCascader =
    elCascader &&
    elCascader.closest('.el-input-group__prepend, .fc-search-power')
      ? elCascader
      : null;
  if (elCascader && !searchCascader) return null;

  let elementSelect = searchCascader
    ? null
    : approved.closest('.el-select, .el-select-v2');
  let antSelect = searchCascader ? null : approved.closest('.ant-select');
  let unwrappedFromContainer = false;
  if (!searchCascader && !elementSelect && !antSelect) {
    const paginationBox = approved.closest(
      '.el-pagination__sizes, .ant-pagination-options, .ant-pagination-options-size-changer',
    );
    if (
      paginationBox &&
      !approved.matches(
        'input, textarea, select, button, a, [role~="button"], [role~="link"]',
      ) &&
      !approved.closest('.ant-pagination-options-quick-jumper')
    ) {
      const nested = one(
        paginationBox,
        '.el-select, .el-select-v2, .ant-select',
      );
      if (nested && approved.contains(nested)) {
        unwrappedFromContainer = true;
        if (nested.matches('.el-select, .el-select-v2')) elementSelect = nested;
        else antSelect = nested;
      }
    }
  }
  const ariaSelect =
    !searchCascader && !elementSelect && !antSelect
      ? approved.closest('[role="combobox"], [aria-haspopup="listbox"]')
      : null;
  const container = searchCascader ?? elementSelect ?? antSelect ?? ariaSelect;
  if (!container) return null;
  const owner = container;
  const family: 'element' | 'ant' | 'aria' | 'cascader-search' = searchCascader
    ? 'cascader-search'
    : elementSelect
      ? 'element'
      : antSelect
        ? 'ant'
        : 'aria';

  const hasElementPlusWrapper =
    family === 'element' &&
    owner.querySelector('.el-select__wrapper, .el-select-v2__wrapper') !== null;
  const elementPlusWrapper = hasElementPlusWrapper
    ? one(owner, '.el-select__wrapper, .el-select-v2__wrapper')
    : null;
  if (hasElementPlusWrapper && !elementPlusWrapper) return null;

  const hasElementPlusTrigger =
    family === 'element' &&
    !hasElementPlusWrapper &&
    owner.querySelector('.select-trigger') !== null;
  const elementPlusTrigger = hasElementPlusTrigger
    ? one(owner, '.select-trigger')
    : null;
  if (hasElementPlusTrigger && !elementPlusTrigger) return null;

  const rawElementInputs =
    (family === 'element' || family === 'cascader-search') &&
    !elementPlusWrapper
      ? Array.from(owner.querySelectorAll<DomElement>('input.el-input__inner'))
      : [];
  const elementInput =
    rawElementInputs.length === 1
      ? rawElementInputs[0]!
      : rawElementInputs.length > 1
        ? (() => {
            const shown = rawElementInputs.filter(visible);
            return shown.length === 1 ? shown[0]! : null;
          })()
        : null;
  const elementInputWrapper =
    family === 'element' && !elementPlusWrapper && !elementPlusTrigger
      ? one(owner, '.el-input__wrapper')
      : null;
  const isElementInputObscured = () => {
    if (!elementInput || typeof doc.elementFromPoint !== 'function')
      return false;
    const rect = elementInput.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const top = doc.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    return Boolean(
      top &&
      top !== elementInput &&
      !elementInput.contains(top) &&
      owner.contains(top),
    );
  };
  const legacyElementClickable =
    elementInputWrapper ??
    (isElementInputObscured()
      ? (elementInput?.closest<DomElement>('.el-input') ?? elementInput)
      : elementInput) ??
    one(owner, '.el-input');

  const hasAntSelector =
    family === 'ant' &&
    owner.querySelector('.ant-select-selector, .ant-select-selection') !== null;
  const antSelector = hasAntSelector
    ? one(owner, '.ant-select-selector, .ant-select-selection')
    : null;
  if (hasAntSelector && !antSelector) return null;

  const cascaderSearchClickable = (() => {
    if (family !== 'cascader-search') return null;
    if (typeof doc.elementFromPoint === 'function') {
      const rect = owner.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const top = doc.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        if (top?.closest('.el-tag__close, .el-input__clear')) {
          const suffix = one(owner, '.el-input__suffix');
          if (suffix && visible(suffix)) return suffix;
        }
      }
    }
    return owner as DomElement;
  })();

  const clickable =
    family === 'cascader-search'
      ? cascaderSearchClickable
      : family === 'element'
        ? (elementPlusWrapper ?? elementPlusTrigger ?? legacyElementClickable)
        : family === 'ant'
          ? (antSelector ??
            one(owner, '[role="combobox"]') ??
            (owner as DomElement))
          : (ariaSelect as DomElement);
  if (!clickable) return null;
  const trigger = clickable;
  const hitArea =
    family === 'cascader-search'
      ? (owner as DomElement)
      : family === 'element'
        ? (elementPlusWrapper ??
          elementPlusTrigger ??
          elementInput?.closest<DomElement>('.el-input') ??
          trigger)
        : trigger;
  const matchesApprovedTarget = () => {
    if (approved.closest('.ant-select-clear, .el-tag__close, .el-input__clear'))
      return false;
    if (unwrappedFromContainer) return approved.contains(owner);
    if (family === 'cascader-search')
      return approved === owner || owner.contains(approved);
    if (
      family === 'ant' &&
      owner.contains(approved) &&
      Boolean(approved.closest('.ant-select-arrow'))
    )
      return true;
    return (
      approved === owner ||
      approved === hitArea ||
      approved === trigger ||
      hitArea.contains(approved) ||
      trigger.contains(approved)
    );
  };
  if (!matchesApprovedTarget()) return null;

  // Only model the single-value interaction for standard selects. Prepended
  // search cascaders (FcSearchPower) intentionally use Element Plus multiple
  // tags to represent selected filter fields.
  const multiselect = () =>
    family === 'cascader-search'
      ? false
      : owner.matches(
          '.ant-select-multiple, .is-multiple, .el-select--multiple, .el-select-v2--multiple',
        ) ||
        owner.querySelector(
          '.is-multiple, .el-select__tags, .el-select__tags-text, .el-select-v2__tags, .el-select__selected-item.el-tag, [aria-multiselectable="true"]',
        ) !== null;
  const popupSelector =
    family === 'cascader-search'
      ? '.el-cascader__dropdown, .el-cascader-panel'
      : family === 'element'
        ? '.el-select-dropdown'
        : family === 'ant'
          ? '.ant-select-dropdown'
          : '[role="listbox"]';
  const rowSelector =
    family === 'cascader-search'
      ? '.el-cascader-node'
      : family === 'element'
        ? '.el-select-dropdown__item, .el-select-dropdown__option-item'
        : family === 'ant'
          ? '.ant-select-item-option, .ant-select-dropdown-menu-item'
          : '[role="option"]';
  const ownerSelector =
    family === 'cascader-search'
      ? '.el-cascader'
      : family === 'element'
        ? '.el-select, .el-select-v2'
        : family === 'ant'
          ? '.ant-select'
          : '[role="combobox"], [aria-haspopup="listbox"]';
  const dedupePopups = (nodes: Element[]) =>
    nodes.filter(
      (node) => !nodes.some((other) => other !== node && other.contains(node)),
    );
  const isPersistentMenuHost = (node: Element) =>
    Boolean(
      node.closest(
        'nav, header, [role="navigation"], [role="menubar"], [role="toolbar"]',
      ),
    );
  const triggerIntact = (allowSameOriginQueryChange = false) =>
    sameDocumentUrl(allowSameOriginQueryChange) &&
    approved.isConnected &&
    owner.isConnected &&
    (unwrappedFromContainer
      ? approved.contains(owner)
      : owner.contains(approved)) &&
    matchesApprovedTarget() &&
    trigger.closest(ownerSelector) === owner &&
    visible(trigger);
  const belongsHere = (popup: Element) => {
    const parent = popup.closest(ownerSelector);
    return !parent || parent === owner;
  };
  // Element UI 2.x mounts the popper under this component, then moves that
  // very node to body. Pin local nodes before opening; a concurrently opened
  // popup in body is not an ownership signal.
  const localPopups = new Set(
    dedupePopups(
      Array.from(owner.querySelectorAll(popupSelector)).filter(belongsHere),
    ),
  );
  const preexistingBodyPopups = new Set(
    dedupePopups(
      Array.from(doc.querySelectorAll(popupSelector)).filter(visible),
    ),
  );
  const preexistingMenuPopups = new Set(
    family === 'cascader-search'
      ? []
      : dedupePopups(
          Array.from(doc.querySelectorAll('[role="menu"]')).filter(visible),
        ),
  );
  let openDispatched = false;
  const showsOpen = () => {
    const expanded = [
      owner,
      trigger,
      hitArea,
      ...owner.querySelectorAll(
        '[role="combobox"], [aria-haspopup="listbox"], input, .select-trigger, .el-tooltip__trigger',
      ),
    ].map((element) => element.getAttribute('aria-expanded'));
    if (expanded.includes('true')) return true;
    if (expanded.includes('false')) return false;
    return (
      (family === 'ant' && owner.matches('.ant-select-open')) ||
      (family === 'cascader-search' &&
        (owner.querySelector('.el-input.is-focus') !== null ||
          owner.querySelector(
            '.icon-arrow-down.is-reverse, .el-input__icon.is-reverse, .el-cascader__caret.is-reverse',
          ) !== null)) ||
      // Element Plus 2.0-2.4 and Element UI mark an open list on the .el-input
      // root. .el-input__wrapper.is-focus only says the input has focus, which
      // Element Plus keeps right after a pick while the list is closed.
      (family === 'element' &&
        ((!elementPlusWrapper &&
          (hitArea.matches('.is-focus') ||
            owner.querySelector('.el-input.is-focus') !== null)) ||
          owner.querySelector(
            '.el-select__caret.is-reverse, .el-select__icon.is-reverse, .el-select-v2__caret.is-reverse',
          ) !== null))
    );
  };
  const initiallyShowsOpen = showsOpen();

  function ownedPopups(): {
    owned: boolean;
    ambiguous: boolean;
    strictlyOwned: boolean;
    popups: Element[];
    isMenuPopup?: boolean;
  } {
    // Ant's aria-controls can name the virtual list's hidden ARIA mirror, and
    // Element Plus's aria-controls/aria-owns names the teleported #el-id-* ul
    // (or outer .el-popper). Resolve the enclosing/contained dropdown container.
    const controls = [
      owner,
      trigger,
      hitArea,
      ...owner.querySelectorAll(
        '[role="combobox"], [aria-haspopup="listbox"], input, .select-trigger, .el-tooltip__trigger',
      ),
    ];
    const ids = new Set(
      controls.flatMap((control) =>
        ['aria-controls', 'aria-owns'].flatMap((attr) =>
          (control.getAttribute(attr) ?? '')
            .trim()
            .split(/\s+/)
            .filter(Boolean),
        ),
      ),
    );
    if (ids.size) {
      const popups = new Set<Element>();
      let menuLinked = false;
      for (const id of ids) {
        const linked = doc.querySelectorAll(`#${win.CSS.escape(id)}`);
        if (linked.length > 1)
          return {
            owned: true,
            ambiguous: true,
            strictlyOwned: true,
            popups: [],
          };
        const node = linked[0];
        let layer = node
          ? (node.closest(popupSelector) ?? one(node, popupSelector))
          : null;
        if (!layer && node && family !== 'cascader-search') {
          const menuLayer =
            node.closest('[role="menu"]') ?? one(node, '[role="menu"]');
          if (menuLayer) {
            layer = menuLayer;
            menuLinked = true;
          }
        }
        if (layer && belongsHere(layer)) popups.add(layer);
      }
      // A declared but missing link must not fall back to another open list.
      const resolved = dedupePopups([...popups]);
      return {
        owned: true,
        ambiguous: false,
        strictlyOwned: true,
        popups: resolved,
        isMenuPopup:
          menuLinked &&
          resolved.length > 0 &&
          resolved.every((p) => p.matches('[role="menu"]')),
      };
    }
    if (family === 'element' || family === 'cascader-search') {
      const describedIds = new Set(
        controls.flatMap((control) =>
          (control.getAttribute('aria-describedby') ?? '')
            .trim()
            .split(/\s+/)
            .filter(Boolean),
        ),
      );
      if (describedIds.size) {
        const describedPopups = new Set<Element>();
        for (const id of describedIds) {
          const linked = doc.querySelectorAll(`#${win.CSS.escape(id)}`);
          if (linked.length > 1)
            return {
              owned: true,
              ambiguous: true,
              strictlyOwned: true,
              popups: [],
            };
          const node = linked[0];
          const popper =
            node?.closest(
              '.el-select__popper, .el-select-v2__popper, .el-select-dropdown, .el-cascader__dropdown, .el-cascader-panel',
            ) ??
            node?.closest('.el-popper') ??
            null;
          const layer = popper
            ? (popper.closest(popupSelector) ?? one(popper, popupSelector))
            : null;
          if (layer && belongsHere(layer)) describedPopups.add(layer);
        }
        if (describedPopups.size > 0) {
          return {
            owned: true,
            ambiguous: false,
            strictlyOwned: true,
            popups: dedupePopups([...describedPopups]),
          };
        }
      }
    }
    for (const popup of dedupePopups(
      Array.from(owner.querySelectorAll(popupSelector)).filter(belongsHere),
    ))
      localPopups.add(popup);
    const candidates = dedupePopups(
      [...localPopups].filter(
        (popup) =>
          popup.ownerDocument === doc &&
          popup.matches(popupSelector) &&
          belongsHere(popup),
      ),
    );
    if (family === 'element') {
      // An Element UI popup that was already portalled before this action
      // can be bound by the Vue 2 component's own popper ref. Read identity
      // only; don't call component methods or use it to bypass click checks.
      const vm = (
        owner as Element & {
          __vue__?: {
            $el?: Element;
            $options?: { name?: string };
            $refs?: { popper?: { $el?: unknown } };
          };
        }
      ).__vue__;
      const popup = vm?.$refs?.popper?.$el;
      if (
        vm?.$el === owner &&
        vm.$options?.name === 'ElSelect' &&
        popup instanceof win.Element &&
        popup.ownerDocument === doc &&
        popup.matches(popupSelector) &&
        belongsHere(popup) &&
        !candidates.includes(popup)
      )
        candidates.push(popup);
    }
    if (candidates.length === 0) {
      const visibleBodyPopups = dedupePopups(
        Array.from(doc.querySelectorAll(popupSelector)).filter(
          (popup) =>
            popup.ownerDocument === doc && belongsHere(popup) && visible(popup),
        ),
      );
      const newlyVisible = visibleBodyPopups.filter(
        (popup) => !preexistingBodyPopups.has(popup),
      );
      if (newlyVisible.length > 1)
        return {
          owned: true,
          ambiguous: true,
          strictlyOwned: true,
          popups: [],
        };
      if (newlyVisible.length === 1)
        return {
          owned: true,
          ambiguous: false,
          strictlyOwned: true,
          popups: newlyVisible,
        };
      if (initiallyShowsOpen) {
        if (visibleBodyPopups.length > 1)
          return {
            owned: true,
            ambiguous: true,
            strictlyOwned: false,
            popups: [],
          };
        if (visibleBodyPopups.length === 1)
          return {
            owned: true,
            ambiguous: false,
            strictlyOwned: false,
            popups: visibleBodyPopups,
          };
      }
      // Strictly proven newly-opened body [role="menu"] fallback for generic
      // comboboxes: only after this action clicked the trigger, never reusing
      // pre-existing navigation/toolbar menus.
      if (family !== 'cascader-search' && openDispatched) {
        const newlyVisibleMenus = dedupePopups(
          Array.from(doc.querySelectorAll('[role="menu"]')).filter(
            (popup) =>
              popup.ownerDocument === doc &&
              belongsHere(popup) &&
              visible(popup) &&
              !isPersistentMenuHost(popup) &&
              !popup.closest('.el-cascader__dropdown, .el-cascader-panel') &&
              !preexistingMenuPopups.has(popup),
          ),
        );
        if (newlyVisibleMenus.length > 1)
          return {
            owned: true,
            ambiguous: true,
            strictlyOwned: true,
            popups: [],
            isMenuPopup: true,
          };
        if (newlyVisibleMenus.length === 1)
          return {
            owned: true,
            ambiguous: false,
            strictlyOwned: true,
            popups: newlyVisibleMenus,
            isMenuPopup: true,
          };
      }
    }
    return {
      owned: candidates.length > 0,
      ambiguous: false,
      strictlyOwned: candidates.length > 0,
      popups: candidates,
    };
  }

  const searchBar =
    family === 'cascader-search'
      ? owner.closest('.fc-search-power, .el-input-group')
      : null;

  function extractCascaderTags(): string[] {
    if (family !== 'cascader-search') return [];
    const tagsRoot = owner.querySelector('.el-cascader__tags');
    if (!tagsRoot) return [];
    const tags = Array.from(tagsRoot.querySelectorAll('.el-tag')).filter(
      (tag) => visible(tag),
    );
    const labels: string[] = [];
    for (const tag of tags) {
      const content = tag.querySelector('.el-tag__content');
      const label =
        content && visible(content)
          ? textOf(content)
          : textExcluding(tag, '.el-tag__close');
      if (label) labels.push(label);
    }
    return labels;
  }

  function readCriteriaItems(): string[] {
    if (family !== 'cascader-search') return [];
    const scope = searchBar?.parentElement ?? owner.parentElement ?? null;
    if (!scope) return [];
    return Array.from(scope.querySelectorAll('.fc-search-criteria-item'))
      .filter((item) => visible(item))
      .map((item) => textExcluding(item, '.fc-icon-close, .el-tag__close'))
      .filter(Boolean);
  }

  function extractElementSlotValue(root: Element): string | null {
    const rawLabels = Array.from(
      root.querySelectorAll(
        '.el-select__selected-item, .el-select__placeholder, .el-select-v2__selected-item, .el-select-v2__placeholder',
      ),
    ).filter(
      (item) =>
        !item.matches(
          '.el-select__input-wrapper, .el-select-v2__input-wrapper, .is-transparent, .is-hidden',
        ) && visible(item),
    );
    const labels = rawLabels.filter(
      (item) =>
        !rawLabels.some((other) => other !== item && other.contains(item)),
    );
    return labels.length > 1 ? null : labels[0] ? textOf(labels[0]) : '';
  }

  function displayValue(allowSameOriginQueryChange = false): string | null {
    if (!triggerIntact(allowSameOriginQueryChange)) return null;
    if (family === 'cascader-search') {
      const tags = extractCascaderTags();
      if (tags.length > 0) return tags.join(', ');
      if (elementInput)
        return normalize((elementInput as HTMLInputElement).value);
      const visibleInputs = Array.from(
        owner.querySelectorAll<HTMLInputElement>('input.el-input__inner'),
      ).filter(visible);
      if (visibleInputs.length === 1) return normalize(visibleInputs[0]!.value);
      return '';
    }
    if (elementPlusWrapper) {
      if (
        !elementPlusWrapper.querySelector(
          '.el-select__selection, .el-select__selected-item, .el-select__placeholder, .el-select-v2__selection, .el-select-v2__selected-item, .el-select-v2__placeholder',
        )
      )
        return null;
      return extractElementSlotValue(elementPlusWrapper);
    }
    if (family === 'element') {
      if (elementInput)
        return normalize((elementInput as HTMLInputElement).value);
      const visibleInputs = Array.from(
        owner.querySelectorAll<HTMLInputElement>('input.el-input__inner'),
      ).filter(visible);
      if (visibleInputs.length === 1) return normalize(visibleInputs[0]!.value);
      if (
        owner.querySelector(
          '.el-select__selection, .el-select__selected-item, .el-select__placeholder, .el-select-v2__selection, .el-select-v2__selected-item, .el-select-v2__placeholder',
        )
      )
        return extractElementSlotValue(owner);
      if (
        !owner.querySelector('input.el-input__inner') &&
        !trigger.querySelector(popupSelector)
      ) {
        return textExcluding(
          trigger,
          '.el-select__placeholder, .el-select-v2__placeholder, .el-input__suffix, .el-select__suffix, .el-select__caret, .el-select-dropdown',
        );
      }
      return null;
    }
    if (trigger.localName === 'input')
      return normalize((trigger as HTMLInputElement).value);
    if (family === 'ant') {
      const labels = Array.from(
        trigger.querySelectorAll(
          '.ant-select-selection-item, .ant-select-selection-selected-value',
        ),
      ).filter(visible);
      if (labels.length > 1) return null;
      if (labels[0]) return textOf(labels[0]);
      const rendered = one(trigger, '.ant-select-selection__rendered');
      if (rendered && visible(rendered)) {
        return textExcluding(
          rendered,
          '.ant-select-selection__placeholder, .ant-select-selection-placeholder, .ant-select-search, .ant-select-selection-search, .ant-select-dropdown',
        );
      }
      if (!antSelector) {
        return textExcluding(
          trigger,
          '.ant-select-selection__placeholder, .ant-select-selection-placeholder, .ant-select-search, .ant-select-selection-search, .ant-select-arrow, .ant-select-clear, .ant-select-dropdown',
        );
      }
      return '';
    }
    // Generic comboboxes expose a value on the input or as the trigger's own
    // label; strip any inline listbox/menu so opening does not count as a change.
    return textExcluding(trigger, `${popupSelector}, [role="menu"]`);
  }

  // Element Plus marks a multiple select on its dropdown, not on the root,
  // until a tag is chosen.
  const multiplePopup = (popup: Element) =>
    family === 'cascader-search'
      ? false
      : popup.matches('.is-multiple') ||
        popup.getAttribute('aria-multiselectable') === 'true' ||
        popup.querySelector('[aria-multiselectable="true"]') !== null;
  const original = displayValue();
  if (original === null || multiselect()) return null;
  const initiallyOwned = ownedPopups();
  const hasAriaPopupHint = () =>
    [owner, trigger, ...owner.querySelectorAll('[role="combobox"]')].some(
      (el) =>
        el.getAttribute('aria-haspopup') === 'listbox' ||
        el.getAttribute('aria-expanded') !== null,
    );
  if (family === 'aria' && !initiallyOwned.owned && !hasAriaPopupHint())
    return null;
  // Its dropdown exists (hidden) before the first open, linked by
  // aria-controls: refuse before clicking anything.
  if (initiallyOwned.popups.some(multiplePopup)) return null;
  const alreadyOpen =
    showsOpen() ||
    initiallyOwned.ambiguous ||
    initiallyOwned.popups.some(visible);
  const disabled = (element: Element) =>
    Boolean(
      element.closest(
        ':disabled, [aria-disabled="true"], .is-disabled, .ant-select-disabled, .ant-select-item-option-disabled, .ant-select-dropdown-menu-item-disabled',
      ),
    );

  let matchedLabel = wanted;
  const pathSegments =
    family === 'cascader-search'
      ? wanted
          .split('/')
          .map((part) => normalize(part))
          .filter(Boolean)
      : [wanted];
  let cascaderStepIndex = 0;
  const matchedCascaderPath: string[] = [];
  let chosenCascaderRow: DomElement | null = null;
  let preChooseDisplay: string | null = original;
  let preChooseTags: string[] = extractCascaderTags();
  let preChooseCriteria: string[] = readCriteriaItems();

  const isCascaderBranch = (row: Element) =>
    row.getAttribute('aria-haspopup') === 'true' ||
    row.querySelector('.el-cascader-node__postfix, .arrow-right') !== null;

  const isCascaderNodeChecked = (row: Element) => {
    if (row.matches('.is-active')) return true;
    const cb = row.querySelector('.el-checkbox');
    if (cb?.matches('.is-checked')) return true;
    const cbInputWrap = row.querySelector('.el-checkbox__input');
    if (cbInputWrap?.matches('.is-checked')) return true;
    const cbInput = row.querySelector<HTMLInputElement>(
      'input.el-checkbox__original, input[type="checkbox"]',
    );
    return Boolean(cbInput?.checked);
  };

  const cascaderClickTarget = (row: DomElement): DomElement => {
    const checkboxes = Array.from(
      row.querySelectorAll<DomElement>('.el-checkbox'),
    ).filter((cb) => cb.closest('.el-cascader-node') === row && visible(cb));
    if (checkboxes.length === 1) return checkboxes[0]!;
    const inputs = Array.from(
      row.querySelectorAll<DomElement>('.el-checkbox__input'),
    ).filter((cb) => cb.closest('.el-cascader-node') === row && visible(cb));
    if (inputs.length === 1) return inputs[0]!;
    return row;
  };

  function matchCascaderRows(
    rows: DomElement[],
    targetWanted: string,
    targetCanonical: string,
  ):
    | { kind: 'found'; row: DomElement; label: string }
    | { kind: 'none' }
    | { kind: 'ambiguous' } {
    let exactMatch: { row: DomElement; label: string } | null = null;
    let exactAmbiguous = false;
    let canonicalMatch: { row: DomElement; label: string } | null = null;
    let canonicalAmbiguous = false;
    for (const row of rows) {
      if (!visible(row)) continue;
      const labelNode = row.querySelector('.el-cascader-node__label') ?? row;
      if (labelNode !== row && !visible(labelNode)) continue;
      const labelText = textOf(labelNode);
      if (labelText === targetWanted) {
        if (exactMatch) {
          exactAmbiguous = true;
          break;
        }
        exactMatch = { row, label: labelText };
      } else if (canonicalize(labelText) === targetCanonical) {
        if (canonicalMatch) canonicalAmbiguous = true;
        else canonicalMatch = { row, label: labelText };
      }
    }
    if (exactAmbiguous) return { kind: 'ambiguous' };
    if (exactMatch) return { kind: 'found', ...exactMatch };
    if (canonicalAmbiguous) return { kind: 'ambiguous' };
    if (canonicalMatch) return { kind: 'found', ...canonicalMatch };
    return { kind: 'none' };
  }

  function findOption(): OptionLookup {
    if (!triggerIntact()) return { kind: 'stale', element: null };
    const association = ownedPopups();
    const candidates = association.popups.filter(visible);
    if (association.ambiguous || candidates.length > 1)
      return { kind: 'popup_ambiguous', element: null };
    const popup = candidates[0];
    if (!popup) return { kind: 'no_popup', element: null };
    if (multiplePopup(popup) || multiselect())
      return { kind: 'multiple', element: null };

    if (family === 'cascader-search') {
      if (pathSegments.length === 0)
        return { kind: 'no_option', element: null };
      const visibleMenus = Array.from(
        popup.querySelectorAll('.el-cascader-menu'),
      ).filter(visible);
      const collectRows = (scope: Element): DomElement[] =>
        Array.from(scope.querySelectorAll<DomElement>(rowSelector)).filter(
          (row) => {
            const enclosingPopup = row.closest(popupSelector);
            return (
              enclosingPopup === popup ||
              (enclosingPopup !== null && popup.contains(enclosingPopup))
            );
          },
        );
      // Support literal labels containing "/" before splitting into path steps.
      if (cascaderStepIndex === 0 && pathSegments.length > 1) {
        const allRows = collectRows(popup);
        if (allRows.length > 3000) return { kind: 'scan_limit', element: null };
        const direct = matchCascaderRows(allRows, wanted, wantedCanonical);
        if (direct.kind === 'ambiguous')
          return { kind: 'option_ambiguous', element: null };
        if (direct.kind === 'found' && !isCascaderBranch(direct.row)) {
          const targetEl = cascaderClickTarget(direct.row);
          if (disabled(direct.row) || disabled(targetEl))
            return { kind: 'disabled', element: null };
          matchedLabel = direct.label;
          return {
            kind: 'found',
            element: targetEl,
            row: direct.row,
            label: direct.label,
          };
        }
      }
      const segmentWanted = pathSegments[cascaderStepIndex];
      if (!segmentWanted) return { kind: 'no_option', element: null };
      const segmentCanonical = canonicalize(segmentWanted);
      let scope: Element | null = null;
      if (pathSegments.length === 1) {
        scope = popup;
      } else if (visibleMenus.length > 0) {
        scope = visibleMenus[cascaderStepIndex] ?? null;
      } else if (cascaderStepIndex === 0) {
        scope = popup;
      }
      if (!scope) return { kind: 'no_option', element: null };
      const rows = collectRows(scope);
      if (rows.length > 3000) return { kind: 'scan_limit', element: null };
      const match = matchCascaderRows(rows, segmentWanted, segmentCanonical);
      if (match.kind === 'ambiguous')
        return { kind: 'option_ambiguous', element: null };
      if (match.kind === 'none') return { kind: 'no_option', element: null };
      const isFinalSegment = cascaderStepIndex >= pathSegments.length - 1;
      if (isCascaderBranch(match.row)) {
        if (disabled(match.row)) return { kind: 'disabled', element: null };
        const menuEl = match.row.closest('.el-cascader-menu');
        const branchMenuIndex = menuEl ? visibleMenus.indexOf(menuEl) : -1;
        const alreadyExpanded = Boolean(
          (match.row.matches('.in-active-path') ||
            match.row.getAttribute('aria-expanded') === 'true') &&
          branchMenuIndex >= 0 &&
          visibleMenus.length > branchMenuIndex + 1 &&
          visible(visibleMenus[branchMenuIndex + 1]!),
        );
        const branchPath = [
          ...matchedCascaderPath.slice(0, cascaderStepIndex),
          match.label,
        ].join(' / ');
        return {
          kind: 'expand_branch',
          element: match.row,
          label: match.label,
          isFinalSegment,
          alreadyExpanded,
          branchMenuIndex,
          branchPath,
        };
      }
      if (!isFinalSegment) return { kind: 'no_option', element: null };
      const targetEl = cascaderClickTarget(match.row);
      if (disabled(match.row) || disabled(targetEl))
        return { kind: 'disabled', element: null };
      matchedLabel = match.label;
      return {
        kind: 'found',
        element: targetEl,
        row: match.row,
        label: match.label,
      };
    }

    const popupScopeSelector = association.isMenuPopup
      ? '[role="menu"]'
      : popupSelector;
    let rows = Array.from(
      popup.querySelectorAll<DomElement>(rowSelector),
    ).filter((row) => row.closest(popupScopeSelector) === popup);
    if (
      rows.length === 0 &&
      association.strictlyOwned &&
      !popup.querySelector(STANDARD_OPTION_SELECTOR)
    ) {
      rows = Array.from(
        popup.querySelectorAll<DomElement>(
          '[role="menuitem"], [role="menuitemradio"]',
        ),
      ).filter((row) => row.closest(popupScopeSelector) === popup);
    }
    if (rows.length > 3000) return { kind: 'scan_limit', element: null };
    let exactMatch: { element: DomElement; label: string } | null = null;
    let exactAmbiguous = false;
    let canonicalMatch: { element: DomElement; label: string } | null = null;
    let canonicalAmbiguous = false;
    for (const row of rows) {
      const labelNode =
        family === 'ant'
          ? (row.querySelector('.ant-select-item-option-content') ?? row)
          : row;
      if (!visible(row) || (labelNode !== row && !visible(labelNode))) continue;
      const labelText = textOf(labelNode);
      if (labelText === wanted) {
        if (exactMatch) {
          exactAmbiguous = true;
          break;
        }
        exactMatch = { element: row, label: labelText };
      } else if (canonicalize(labelText) === wantedCanonical) {
        if (canonicalMatch) canonicalAmbiguous = true;
        else canonicalMatch = { element: row, label: labelText };
      }
    }
    if (exactAmbiguous) return { kind: 'option_ambiguous', element: null };
    if (exactMatch) {
      if (disabled(exactMatch.element))
        return { kind: 'disabled', element: null };
      matchedLabel = exactMatch.label;
      return {
        kind: 'found',
        element: exactMatch.element,
        label: exactMatch.label,
      };
    }
    if (canonicalAmbiguous) return { kind: 'option_ambiguous', element: null };
    if (canonicalMatch) {
      if (disabled(canonicalMatch.element))
        return { kind: 'disabled', element: null };
      matchedLabel = canonicalMatch.label;
      return {
        kind: 'found',
        element: canonicalMatch.element,
        label: canonicalMatch.label,
      };
    }
    return { kind: 'no_option', element: null };
  }

  function readCascaderChildLabels(branchMenuIndex: number): string[] {
    if (family !== 'cascader-search') return [];
    const association = ownedPopups();
    const popup = association.popups.find(visible);
    if (!popup) return [];
    const menus = Array.from(
      popup.querySelectorAll('.el-cascader-menu'),
    ).filter(visible);
    const childMenu =
      branchMenuIndex >= 0 ? menus[branchMenuIndex + 1] : menus[1];
    if (!childMenu) return [];
    const labels: string[] = [];
    for (const node of childMenu.querySelectorAll('.el-cascader-node')) {
      if (!visible(node)) continue;
      const labelNode = node.querySelector('.el-cascader-node__label') ?? node;
      const text = textOf(labelNode);
      if (text && !labels.includes(text)) labels.push(text);
      if (labels.length >= 12) break;
    }
    return labels;
  }

  const SCROLL_CONTAINER_SELECTORS = [
    '.rc-virtual-list-holder',
    '.el-vl__window',
    '.el-select-dropdown__wrap',
    '.el-cascader-menu__wrap',
    '.el-scrollbar__wrap',
  ];
  const isScrollableElement = (node: Element, requireOverflowCss: boolean) => {
    const el = node as HTMLElement;
    if (
      !visible(el) ||
      typeof el.scrollHeight !== 'number' ||
      typeof el.clientHeight !== 'number' ||
      el.clientHeight <= 0 ||
      el.scrollHeight <= el.clientHeight + 1
    )
      return false;
    if (requireOverflowCss) {
      const style = win.getComputedStyle(el);
      const overflowY = style.overflowY ?? style.overflow ?? '';
      if (overflowY && !['auto', 'scroll', 'overlay'].includes(overflowY))
        return false;
    }
    return true;
  };
  function findScrollContainer(popup: Element): HTMLElement | null {
    let scope: Element = popup;
    if (family === 'cascader-search') {
      const menus = Array.from(
        popup.querySelectorAll('.el-cascader-menu'),
      ).filter(visible);
      if (menus[cascaderStepIndex]) scope = menus[cascaderStepIndex]!;
    }
    for (const selector of SCROLL_CONTAINER_SELECTORS) {
      if (scope.matches(selector) && isScrollableElement(scope, false))
        return scope as HTMLElement;
      for (const node of scope.querySelectorAll(selector)) {
        if (isScrollableElement(node, false)) return node as HTMLElement;
      }
    }
    return isScrollableElement(scope, true) ? (scope as HTMLElement) : null;
  }
  function dispatchScrollEvent(container: HTMLElement) {
    if (typeof container.dispatchEvent !== 'function') return;
    const EventCtor = typeof win.Event === 'function' ? win.Event : null;
    if (EventCtor) container.dispatchEvent(new EventCtor('scroll'));
    else container.dispatchEvent({ type: 'scroll' } as Event);
  }

  let scrollState: {
    container: HTMLElement;
    steps: number;
    started: boolean;
    done: boolean;
  } | null = null;

  function stepVirtualScroll(): VirtualScrollStep {
    if (!triggerIntact())
      return { scrollable: false, moved: false, done: true, steps: 0 };
    const association = ownedPopups();
    const candidates = association.popups.filter(visible);
    if (association.ambiguous || candidates.length !== 1)
      return { scrollable: false, moved: false, done: false, steps: 0 };
    const popup = candidates[0]!;
    const container = findScrollContainer(popup);
    if (!container)
      return { scrollable: false, moved: false, done: false, steps: 0 };
    if (!scrollState || scrollState.container !== container) {
      scrollState = { container, steps: 0, started: false, done: false };
    }
    if (scrollState.done) {
      return {
        scrollable: true,
        moved: false,
        done: true,
        steps: scrollState.steps,
      };
    }
    const maxScroll = Math.max(
      0,
      container.scrollHeight - container.clientHeight,
    );
    if (!scrollState.started) {
      scrollState.started = true;
      if (container.scrollTop > 0) {
        const before = container.scrollTop;
        container.scrollTop = 0;
        if (container.scrollTop !== before) {
          scrollState.steps++;
          dispatchScrollEvent(container);
          return {
            scrollable: true,
            moved: true,
            done: false,
            steps: scrollState.steps,
          };
        }
      }
    }
    if (scrollState.steps >= 40 || container.scrollTop >= maxScroll - 1) {
      scrollState.done = true;
      return {
        scrollable: true,
        moved: false,
        done: true,
        steps: scrollState.steps,
      };
    }
    const stepSize = Math.max(40, Math.floor(container.clientHeight * 0.75));
    const prevTop = container.scrollTop;
    const nextTop = Math.min(maxScroll, prevTop + stepSize);
    if (nextTop <= prevTop) {
      scrollState.done = true;
      return {
        scrollable: true,
        moved: false,
        done: true,
        steps: scrollState.steps,
      };
    }
    container.scrollTop = nextTop;
    if (container.scrollTop === prevTop) {
      scrollState.done = true;
      return {
        scrollable: false,
        moved: false,
        done: true,
        steps: scrollState.steps,
      };
    }
    scrollState.steps++;
    dispatchScrollEvent(container);
    return {
      scrollable: true,
      moved: true,
      done: false,
      steps: scrollState.steps,
    };
  }

  function ensureOptionInView(node: DomElement): {
    scrolled: boolean;
    connected: boolean;
  } {
    if (!node.isConnected) return { scrolled: false, connected: false };
    const association = ownedPopups();
    const popup = association.popups.find(visible) ?? null;
    const container = popup ? findScrollContainer(popup) : null;
    const rect = node.getBoundingClientRect();
    let needsScroll = false;
    if (container) {
      const box = container.getBoundingClientRect();
      if (
        typeof rect.top === 'number' &&
        typeof rect.bottom === 'number' &&
        typeof box.top === 'number' &&
        typeof box.bottom === 'number' &&
        (rect.top < box.top + 1 || rect.bottom > box.bottom - 1)
      )
        needsScroll = true;
    }
    if (
      !needsScroll &&
      typeof rect.top === 'number' &&
      typeof rect.bottom === 'number' &&
      typeof win.innerHeight === 'number' &&
      win.innerHeight > 0 &&
      (rect.top < 0 || rect.bottom > win.innerHeight)
    )
      needsScroll = true;
    if (!needsScroll || typeof node.scrollIntoView !== 'function')
      return { scrolled: false, connected: node.isConnected };
    const beforeTop = container?.scrollTop ?? 0;
    node.scrollIntoView({ block: 'nearest' });
    const afterTop = container?.scrollTop ?? 0;
    if (container && afterTop !== beforeTop) dispatchScrollEvent(container);
    return {
      scrolled: container ? afterTop !== beforeTop : true,
      connected: node.isConnected,
    };
  }

  const isSafeCascaderCheckboxLabel = (el: Element): boolean =>
    el.localName === 'label' &&
    el.matches('.el-checkbox') &&
    Boolean(el.closest('.el-cascader-node'));
  const isSafeCascaderCheckboxInput = (el: Element): boolean =>
    el.localName === 'input' &&
    (el as HTMLInputElement).type === 'checkbox' &&
    Boolean(el.closest('.el-checkbox')) &&
    Boolean(el.closest('.el-cascader-node'));
  const isSafeCascaderTextLabel = (el: Element): boolean =>
    el.localName === 'label' &&
    !el.getAttribute('for') &&
    Boolean(el.closest('.el-cascader-node__label')) &&
    Boolean(el.closest('.el-cascader-node'));

  // Playwright can click a descendant at the center, and native/ARIA
  // activation can belong to an ancestor. Refuse both.
  function unsafeSurface(phase: ClickPhase, node: DomElement) {
    const activation = 'button, a, label, [role~="button"], [role~="link"]';
    const textInput = (element: Element) =>
      element.localName === 'input' &&
      ['text', 'search'].includes((element as HTMLInputElement).type);
    const sensitive =
      '[data-sensitive="true"], [autocomplete="current-password"], [autocomplete="new-password"], input[type="password"], input[type="hidden"]';
    const allowCascaderParts =
      family === 'cascader-search' &&
      (phase === 'choose' || phase === 'expand');
    const ancestorRoot =
      allowCascaderParts &&
      phase === 'choose' &&
      node.matches('.el-checkbox__input') &&
      node.parentElement &&
      isSafeCascaderCheckboxLabel(node.parentElement)
        ? node.parentElement.parentElement
        : node.parentElement;
    return Boolean(
      ancestorRoot?.closest(activation) ||
      node.closest(sensitive) ||
      node.querySelector(sensitive) ||
      // A shadow or embedded browsing context could hide a nested hit target
      // from light-DOM inspection. These aren't standard dropdown rows.
      Array.from(node.querySelectorAll('*')).some(
        (child) =>
          child.shadowRoot ||
          child.localName.includes('-') ||
          ['iframe', 'object', 'embed'].includes(child.localName),
      ) ||
      node.shadowRoot ||
      node.localName.includes('-') ||
      (node.matches(activation) &&
        !(
          phase === 'open' &&
          node.localName === 'button' &&
          (node as HTMLButtonElement).type === 'button'
        ) &&
        !(
          allowCascaderParts &&
          phase === 'choose' &&
          isSafeCascaderCheckboxLabel(node)
        )) ||
      (node.localName === 'input' && !(phase === 'open' && textInput(node))) ||
      Array.from(
        node.querySelectorAll(`${activation}, input, select, textarea`),
      ).some(
        (child) =>
          !(
            phase === 'open' &&
            textInput(child) &&
            child.matches(
              'input[role="combobox"],.ant-select-selection-search-input,.ant-select-search__field,.el-select__input,.el-select-v2__combobox-input,.el-input__inner',
            )
          ) &&
          !(
            allowCascaderParts &&
            (isSafeCascaderCheckboxLabel(child) ||
              isSafeCascaderCheckboxInput(child) ||
              isSafeCascaderTextLabel(child))
          ),
      ) ||
      ['select', 'textarea'].includes(node.localName),
    );
  }

  function inspectClick(phase: ClickPhase, node: DomElement): ActivationCheck {
    if (!visible(node) || !triggerIntact()) return { kind: 'stale' };
    if (
      disabled(node) ||
      disabled(owner) ||
      (elementInput !== null && disabled(elementInput))
    )
      return { kind: 'disabled' };
    let targetLabel = matchedLabel;
    let semanticNode: DomElement = node;
    if (phase === 'open') {
      if (node !== trigger || showsOpen() || ownedPopups().popups.some(visible))
        return { kind: 'stale' };
    } else if (phase === 'expand') {
      const match = findOption();
      if (
        match.kind === 'popup_ambiguous' ||
        match.kind === 'option_ambiguous' ||
        match.kind === 'scan_limit'
      )
        return { kind: match.kind };
      if (match.kind !== 'expand_branch' || match.element !== node)
        return { kind: 'stale' };
      targetLabel = match.label;
      semanticNode = match.element;
    } else {
      const match = findOption();
      if (
        match.kind === 'popup_ambiguous' ||
        match.kind === 'option_ambiguous' ||
        match.kind === 'scan_limit'
      )
        return { kind: match.kind };
      if (match.kind !== 'found' || match.element !== node)
        return { kind: 'stale' };
      targetLabel = match.label ?? matchedLabel;
      semanticNode = match.row ?? node;
    }
    if (
      unsafeSurface(phase, node) ||
      (semanticNode !== node && unsafeSurface(phase, semanticNode))
    )
      return { kind: 'unsafe' };
    if (phase === 'choose') {
      if (family === 'cascader-search') {
        if (isCascaderNodeChecked(semanticNode)) return { kind: 'no_change' };
        const tags = extractCascaderTags();
        const targetCanonical = canonicalize(targetLabel);
        if (
          tags.some(
            (t) => t === targetLabel || canonicalize(t) === targetCanonical,
          )
        )
          return { kind: 'no_change' };
        if (!owner.querySelector('.el-cascader__tags')) {
          const current = displayValue();
          if (
            current === null ||
            current === targetLabel ||
            original === targetLabel
          )
            return { kind: 'no_change' };
        }
      } else {
        // Opening may itself reset/change the visible value. Do not credit a
        // subsequent click for a change that was already visible before it.
        const current = displayValue();
        if (
          current === null ||
          current === targetLabel ||
          original === targetLabel
        )
          return { kind: 'no_change' };
      }
    }
    const text = (
      family === 'cascader-search' && phase !== 'open'
        ? targetLabel
        : textOf(semanticNode)
    ).slice(0, 200);
    return {
      kind: 'safe',
      target: {
        role:
          node.localName === 'button'
            ? 'button'
            : phase === 'expand'
              ? 'menuitem'
              : phase === 'choose'
                ? 'option'
                : 'combobox',
        name: normalize(
          semanticNode.getAttribute('aria-label') ||
            semanticNode.getAttribute('title') ||
            text,
        ).slice(0, 200),
        text,
      },
    };
  }

  const applied = () => {
    if (family === 'cascader-search') {
      if (!triggerIntact(true)) return false;
      const current = displayValue(true);
      if (current === null) return false;
      const tags = extractCascaderTags();
      const criteria = readCriteriaItems();
      const targetCanonical = canonicalize(matchedLabel);
      const matchesLabel = (text: string) =>
        text === matchedLabel || canonicalize(text) === targetCanonical;
      const tagHasMatch = tags.some(matchesLabel);
      const preHadTag = preChooseTags.some(matchesLabel);
      if (tagHasMatch && !preHadTag) return true;
      const fullPathExpected =
        pathSegments.length > 1
          ? canonicalize(
              [
                ...matchedCascaderPath.slice(0, cascaderStepIndex),
                matchedLabel,
              ].join('/'),
            )
          : targetCanonical;
      if (
        current !== original &&
        current !== preChooseDisplay &&
        (matchesLabel(current) || canonicalize(current) === fullPathExpected)
      )
        return true;
      const nodeNowChecked = Boolean(
        chosenCascaderRow &&
        chosenCascaderRow.isConnected &&
        isCascaderNodeChecked(chosenCascaderRow),
      );
      const tagsChanged =
        tags.length !== preChooseTags.length ||
        tags.some((t, i) => t !== preChooseTags[i]);
      const parseCollapseCount = (list: string[]) => {
        const badge = list.find((t) => /^\+\s*\d+$/.test(t));
        return badge ? Number(badge.replace(/[^\d]/g, '')) : 0;
      };
      const collapseCountIncreased =
        preChooseTags.length > 0 &&
        parseCollapseCount(tags) > parseCollapseCount(preChooseTags);
      const criteriaHasMatch = criteria.some(
        (c) =>
          !preChooseCriteria.includes(c) &&
          (c.includes(matchedLabel) ||
            canonicalize(c).includes(targetCanonical)),
      );
      if (criteriaHasMatch && (tagsChanged || nodeNowChecked)) return true;
      if (nodeNowChecked && tagsChanged) return true;
      if (collapseCountIncreased) return true;
      return false;
    }
    const current = displayValue(true);
    if (current === null) return false;
    return matchedLabel !== original && current === matchedLabel;
  };
  const isOpen = (): boolean => {
    try {
      return showsOpen() || ownedPopups().popups.some(visible);
    } catch {
      return false;
    }
  };

  // Pointer actionability waits happen *after* the preflight. Keep a capture
  // guard through dispatch so a row cannot grow a submit child (or become an
  // ambiguous match) under the pointer after we checked it. Restored as soon
  // as the click settles; this isn't a general interposition on page scripts.
  function guardClick(
    phase: ClickPhase,
    node: DomElement,
    expected: ClickTarget,
  ) {
    const events = [
      'pointerdown',
      'mousedown',
      'pointerup',
      'mouseup',
      'click',
    ];
    let checked = false;
    let mousedownDispatched = false;
    let clickValidated = false;
    let refused: ActivationFailure | null = null;
    const block = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onActivation = (event: Event) => {
      if (!event.isTrusted) return;
      try {
        if (!refused) {
          if (unsafeSurface(phase, node)) refused = 'unsafe';
          else if (
            family === 'cascader-search' &&
            phase === 'choose' &&
            clickValidated &&
            event.type === 'click' &&
            event.target instanceof win.Element &&
            node.contains(event.target) &&
            isSafeCascaderCheckboxInput(event.target)
          ) {
            // Native <label> activation may forward a synthetic click to its
            // nested checkbox input after the primary click already passed.
          } else if (
            (phase === 'choose' || phase === 'expand') &&
            mousedownDispatched &&
            (event.type === 'pointerup' ||
              event.type === 'mouseup' ||
              event.type === 'click')
          ) {
            // Components that select and/or close on mousedown may hide the
            // row or already reflect matchedLabel before mouseup/click arrives.
            const alreadySelectedOrClosed =
              !event.composedPath().includes(node) ||
              !visible(node) ||
              !isOpen() ||
              (phase === 'choose' && applied());
            if (!alreadySelectedOrClosed) {
              if (!triggerIntact()) refused = 'stale';
              else if (event.type === 'click') {
                const live = inspectClick(phase, node);
                if (live.kind !== 'safe') refused = live.kind;
                else if (
                  live.target.role !== expected.role ||
                  live.target.name !== expected.name ||
                  live.target.text !== expected.text
                )
                  refused = 'stale';
                else clickValidated = true;
              }
            }
          } else if (
            !event.composedPath().includes(node) ||
            !triggerIntact() ||
            !visible(node)
          )
            refused = 'stale';
          else if (
            !checked ||
            ((phase === 'choose' || phase === 'expand') &&
              (event.type === 'mousedown' || event.type === 'click'))
          ) {
            const live = inspectClick(phase, node);
            if (live.kind !== 'safe') refused = live.kind;
            else if (
              live.target.role !== expected.role ||
              live.target.name !== expected.name ||
              live.target.text !== expected.text
            )
              refused = 'stale';
            else if (event.type === 'click') clickValidated = true;
            checked = true;
          }
          if (!refused && event.type === 'mousedown') {
            mousedownDispatched = true;
          }
        }
      } catch {
        refused = 'stale';
      }
      if (refused) block(event);
    };
    const onSubmit = (event: Event) => {
      refused = 'unsafe';
      block(event);
    };
    for (const type of events) win.addEventListener(type, onActivation, true);
    win.addEventListener('submit', onSubmit, true);
    return {
      outcome: (dispatched: boolean) =>
        refused ?? (dispatched && !checked ? 'stale' : null),
      stop: () => {
        for (const type of events)
          win.removeEventListener(type, onActivation, true);
        win.removeEventListener('submit', onSubmit, true);
      },
    };
  }

  return {
    trigger,
    alreadyOpen,
    findOption,
    stepVirtualScroll,
    ensureOptionInView,
    inspectClick,
    guardClick,
    applied,
    markOpenDispatched: () => {
      openDispatched = true;
    },
    prepareChoose: () => {
      if (family !== 'cascader-search') return;
      const match = findOption();
      chosenCascaderRow =
        match.kind === 'found' ? (match.row ?? match.element) : null;
      preChooseDisplay = displayValue();
      preChooseTags = extractCascaderTags();
      preChooseCriteria = readCriteriaItems();
    },
    advanceCascaderStep: (branchLabel: string) => {
      if (family !== 'cascader-search') return;
      matchedCascaderPath[cascaderStepIndex] = branchLabel;
      cascaderStepIndex++;
      scrollState = null;
    },
    readCascaderChildLabels,
    // Whether this control's list shows now. Read-only, for closing a list
    // this action opened before it reports a failure.
    isOpen,
    // The select's own text input (or trigger when no text input exists):
    // Escape there closes a dropdown this action opened without clicking
    // anything else on the page.
    dismissTarget: (): DomElement | null =>
      trigger.localName === 'input'
        ? trigger
        : (elementInput ??
          one(
            owner,
            'input[role="combobox"], input.el-select__input, input.el-select-v2__combobox-input, input.ant-select-selection-search-input, input.ant-select-search__field, input.el-input__inner',
          ) ??
          trigger),
  };
}

type Failure = {
  status: 'failed' | 'denied';
  reasonCode: StableReasonCode;
  reason: string;
};
type SelectResult = { status: 'succeeded' } | Failure;
const failure = (
  reasonCode: StableReasonCode,
  reason: string,
  status: Failure['status'] = 'failed',
): Failure => ({ status, reasonCode, reason });
const changed = () =>
  failure(CODE.VERSION_CONFLICT, '下拉控件或浮层已变化，请重新观察。');
function rejected(kind: ActivationFailure): Failure {
  if (kind === 'scan_limit')
    return failure(
      CODE.OPTION_SCAN_LIMIT,
      '浮层选项过多，无法在查找上限内确认唯一匹配。',
    );
  if (kind === 'popup_ambiguous' || kind === 'option_ambiguous')
    return failure(
      CODE.OPTION_AMBIGUOUS,
      kind === 'popup_ambiguous'
        ? '出现多个候选下拉浮层，无法确认归属。'
        : '浮层内有多个可见的同名选项，无法唯一匹配。',
    );
  if (kind === 'disabled')
    return failure(CODE.TARGET_DISABLED, '下拉控件或匹配的选项不可用。');
  if (kind === 'no_change')
    return failure(
      CODE.OPTION_NOT_APPLIED,
      '点击选项前显示值已相同或不可读，未确认有可验证的值变更。',
    );
  if (kind === 'unsafe')
    return failure(
      CODE.POLICY_DENIED,
      '下拉动作不能点击提交按钮、链接或其他嵌套操作。',
      'denied',
    );
  return changed();
}

/** Compound interaction under one select_option grant. Each real click needs
 * the normal click policy; a locator never rebinds if its DOM object goes stale. */
export async function selectCustomOption(
  approved: Handle,
  value: string,
  options: {
    authorizeClick: (
      element: Handle,
      target: ClickTarget,
    ) => Promise<StableReasonCode | null>;
    settleAfterClick: () => Promise<{ stable: boolean }>;
    captureSelection: () => Promise<unknown>;
    onWriteDispatch?: () => void;
    signal?: AbortSignal | undefined;
  },
): Promise<SelectResult> {
  const checkCancelled = () => {
    if (options.signal?.aborted) throw new Error(CODE.USER_CANCELLED);
  };
  checkCancelled();
  if (!value.trim())
    return failure(CODE.OPTION_NOT_FOUND, '自定义下拉需要非空的可见选项文字。');
  const deadline = Date.now() + 9000;
  const probe = await approved.evaluateHandle(createCustomSelectProbe, value);
  const pause = () => delay(75, undefined, { signal: options.signal });
  // A list this call opened is closed again when the call fails, so it cannot
  // cover the fields below it (the next click on one of them would wait for
  // its full timeout). Only Escape on the select's own input is used; nothing
  // else on the page is clicked, and a list that was open before stays open.
  let openAttempted = false;
  let keepOpenOnFailure = false;
  const isOpen = () =>
    probe.evaluate((state) => state?.isOpen?.() ?? false).catch(() => false);
  async function closeWhatThisCallOpened(): Promise<boolean> {
    if (!openAttempted || options.signal?.aborted) return true;
    if (!(await isOpen())) return true;
    const handle = await probe.evaluateHandle(
      (state) => state?.dismissTarget?.() ?? null,
    );
    try {
      await handle.asElement()?.press('Escape', { timeout: 1000 });
    } catch {
      // Verified below: a list still showing is reported, not clicked away.
    } finally {
      await handle.dispose().catch(() => {});
    }
    const until = Date.now() + 1000;
    for (;;) {
      if (!(await isOpen())) return true;
      if (Date.now() >= until) return false;
      await delay(75);
    }
  }
  const attempt = async (): Promise<SelectResult> => {
    const start = await probe.evaluate(
      (state) => state && { alreadyOpen: state.alreadyOpen },
    );
    if (!start) {
      const refusalKind = await approved
        .evaluate((element) => {
          if (
            element.closest(
              '[role="option"], [role="menuitem"], [role="menuitemradio"], .el-cascader-node, .el-select-dropdown__item, .el-select-dropdown__option-item, .ant-select-item-option, .ant-select-dropdown-menu-item',
            )
          )
            return 'option';
          if (element.closest('.el-cascader')) return 'cascader';
          if (element.closest('.ant-cascader')) return 'ant-cascader';
          if (element.closest('.el-tree-select')) return 'tree-select';
          return 'other';
        })
        .catch(() => 'other');
      return failure(
        CODE.SELECT_TARGET_UNSUPPORTED,
        refusalKind === 'cascader'
          ? '目标是多级级联选择器（el-cascader），select_option 仅支持单级单选下拉；请使用 click 展开级联面板并逐级点击菜单项。'
          : refusalKind === 'ant-cascader'
            ? '目标是多级级联选择器（ant-cascader），请使用 click 展开级联面板并逐级点击菜单项。'
            : refusalKind === 'tree-select'
              ? '目标是树形选择器（el-tree-select），请使用 click 展开树节点并逐级点击目标项。'
              : refusalKind === 'option'
                ? '目标是已展开的下拉选项节点，而非下拉触发控件；请直接对该选项使用 click，或对下拉框触发器使用 select_option。'
                : '目标不是支持的单选下拉控件。',
      );
    }
    async function click(
      phase: ClickPhase,
      element: Handle,
    ): Promise<Failure | null> {
      checkCancelled();
      const inspect = () =>
        probe.evaluate(
          (state, args) => state!.inspectClick(args.phase, args.element),
          { phase, element },
        );
      const before = await inspect();
      if (before.kind !== 'safe') return rejected(before.kind);
      const reasonCode = await options.authorizeClick(element, before.target);
      if (reasonCode === CODE.VERSION_CONFLICT) return changed();
      if (reasonCode)
        return failure(
          reasonCode,
          '当前动作策略不允许点击此下拉控件或选项。',
          'denied',
        );
      const live = await inspect();
      if (live.kind !== 'safe') return rejected(live.kind);
      if (JSON.stringify(live.target) !== JSON.stringify(before.target))
        return changed();
      checkCancelled();
      const timeout = Math.min(2000, deadline - Date.now());
      if (timeout <= 0)
        return failure(CODE.ACTION_TIMEOUT, '下拉选择超过动作等待上限。');
      const guard = await probe.evaluateHandle(
        (state, input) =>
          state!.guardClick(input.phase, input.element, input.expected),
        { phase, element, expected: before.target },
      );
      try {
        checkCancelled();
        options.onWriteDispatch?.();
        const clickError = await element.click({ timeout }).then(
          () => null,
          (error: unknown) => ({ error }),
        );
        checkCancelled();
        const refused = await guard
          .evaluate(
            (check, dispatched) => check.outcome(dispatched),
            clickError === null,
          )
          .catch(() => null);
        if (refused) return rejected(refused);
        if (clickError) throw clickError.error;
        return null;
      } finally {
        await guard.evaluate((check) => check.stop()).catch(() => {});
        await guard.dispose().catch(() => {});
      }
    }
    if (!start.alreadyOpen) {
      const handle = await probe.evaluateHandle((state) => state!.trigger);
      try {
        const element = handle.asElement();
        if (!element) return changed();
        openAttempted = true;
        const opened = await click('open', element);
        if (opened) return opened;
        await probe
          .evaluate((state) => state?.markOpenDispatched?.())
          .catch(() => {});
      } finally {
        await handle.dispose().catch(() => {});
      }
    }

    let optionDeadline = Math.min(deadline, Date.now() + 2500);
    let scrollStartedAt: number | null = null;
    let inViewRetried = false;
    for (;;) {
      checkCancelled();
      const match = await probe.evaluateHandle((state) => state!.findOption());
      let shouldScrollPause = false;
      try {
        const kind = await match.evaluate((result) => result.kind);
        if (kind === 'expand_branch') {
          const branchInfo = await match.evaluate((result) =>
            result.kind === 'expand_branch'
              ? {
                  label: result.label,
                  isFinalSegment: result.isFinalSegment,
                  alreadyExpanded: result.alreadyExpanded,
                  branchMenuIndex: result.branchMenuIndex,
                  branchPath: result.branchPath,
                }
              : null,
          );
          if (!branchInfo) return changed();
          if (!branchInfo.alreadyExpanded) {
            const handle = await match.evaluateHandle(
              (result) => result.element,
            );
            try {
              const element = handle.asElement();
              if (!element) return changed();
              const viewState = await probe
                .evaluate(
                  (state, el) => state?.ensureOptionInView?.(el) ?? null,
                  element,
                )
                .catch(() => null);
              if (
                viewState &&
                (viewState.scrolled || !viewState.connected) &&
                !inViewRetried
              ) {
                inViewRetried = true;
                await delay(50, undefined, { signal: options.signal });
                continue;
              }
              const expanded = await click('expand', element);
              if (expanded) return expanded;
            } finally {
              await handle.dispose().catch(() => {});
            }
          }
          if (branchInfo.isFinalSegment) {
            if (!branchInfo.alreadyExpanded) {
              await options.settleAfterClick().catch(() => {});
            }
            let childLabels: string[] = [];
            const expandDeadline = Math.min(deadline, Date.now() + 1500);
            for (;;) {
              checkCancelled();
              childLabels = await probe
                .evaluate(
                  (state, idx) => state?.readCascaderChildLabels?.(idx) ?? [],
                  branchInfo.branchMenuIndex,
                )
                .catch(() => []);
              if (childLabels.length > 0 || Date.now() >= expandDeadline) break;
              await pause();
            }
            keepOpenOnFailure = true;
            const examplePath =
              childLabels.length > 0
                ? `${branchInfo.branchPath} / ${childLabels[0]}`
                : `${branchInfo.branchPath} / 子项`;
            const detail =
              childLabels.length > 0
                ? `已展开子选项：${childLabels.join('、')}`
                : '已展开二级子菜单';
            return failure(
              CODE.SELECT_TARGET_UNSUPPORTED,
              `「${branchInfo.label}」为级联父分类，${detail}，请用 click 或传入「${examplePath}」选择具体子项。`,
            );
          }
          await probe.evaluate(
            (state, label) => state!.advanceCascaderStep(label),
            branchInfo.label,
          );
          optionDeadline = Math.min(deadline, Date.now() + 2500);
          scrollStartedAt = null;
          inViewRetried = false;
          continue;
        }
        if (kind === 'found') {
          const handle = await match.evaluateHandle((result) => result.element);
          try {
            const element = handle.asElement();
            if (!element) return changed();
            const viewState = await probe
              .evaluate(
                (state, el) => state?.ensureOptionInView?.(el) ?? null,
                element,
              )
              .catch(() => null);
            if (
              viewState &&
              (viewState.scrolled || !viewState.connected) &&
              !inViewRetried
            ) {
              inViewRetried = true;
              await delay(50, undefined, { signal: options.signal });
              continue;
            }
            await probe
              .evaluate((state) => state?.prepareChoose?.())
              .catch(() => {});
            const clicked = await click('choose', element);
            if (clicked) return clicked;
            break;
          } finally {
            await handle.dispose().catch(() => {});
          }
        }
        if (kind === 'multiple') {
          // Opening revealed a multiple select; the list this action opened
          // is closed again below like any other failure.
          return failure(
            CODE.SELECT_TARGET_UNSUPPORTED,
            '目标是多选下拉控件，只支持单选下拉。',
          );
        }
        if (kind !== 'no_popup' && kind !== 'no_option') return rejected(kind);
        if (kind === 'no_option') {
          const scrollStep = await probe
            .evaluate((state) => state?.stepVirtualScroll?.() ?? null)
            .catch(() => null);
          if (scrollStep?.scrollable) {
            if (scrollStartedAt === null) {
              scrollStartedAt = Date.now();
              optionDeadline = Math.max(
                optionDeadline,
                Math.min(deadline, scrollStartedAt + 4000),
              );
            }
            if (scrollStep.moved) {
              shouldScrollPause = true;
            } else if (scrollStep.done && scrollStep.steps >= 2) {
              return failure(
                CODE.OPTION_NOT_FOUND,
                '下拉浮层内没有文字完全匹配的可见选项。',
              );
            }
          }
        }
        if (Date.now() >= optionDeadline)
          return failure(
            CODE.OPTION_NOT_FOUND,
            kind === 'no_popup'
              ? '没有观察到属于此控件的新下拉浮层。'
              : '下拉浮层内没有文字完全匹配的可见选项。',
          );
      } finally {
        await match.dispose().catch(() => {});
      }
      await (shouldScrollPause
        ? delay(60, undefined, { signal: options.signal })
        : pause());
    }

    const unverified = () =>
      failure(
        CODE.OPTION_NOT_APPLIED,
        '点击后未确认下拉控件的显示值稳定变更为指定选项。',
      );
    if (!(await options.settleAfterClick()).stable) return unverified();
    const valueDeadline = Math.min(deadline, Date.now() + 1800);
    let matchingSince: number | null = null;
    for (;;) {
      checkCancelled();
      const now = Date.now();
      if (now >= valueDeadline) return unverified();
      if (await probe.evaluate((state) => state!.applied())) {
        matchingSince ??= now;
        if (now - matchingSince >= 250) {
          // Observe while the same trigger still displays the picked value;
          // if it rolled back during snapshot capture, don't report success.
          await options.captureSelection();
          checkCancelled();
          return (await probe.evaluate((state) => state!.applied()))
            ? { status: 'succeeded' }
            : unverified();
        }
      } else matchingSince = null;
      await pause();
    }
  };
  try {
    const result = await attempt();
    if (
      result.status === 'succeeded' ||
      keepOpenOnFailure ||
      (await closeWhatThisCallOpened())
    )
      return result;
    return {
      ...result,
      reason: `${result.reason}本次动作打开的下拉浮层未能用 Escape 关闭。`,
    };
  } catch (error) {
    await closeWhatThisCallOpened().catch(() => false);
    if (
      !options.signal?.aborted &&
      /element is not attached|frame was detached|execution context was destroyed/i.test(
        String(error),
      )
    )
      return changed();
    throw error;
  } finally {
    await probe.dispose().catch(() => {});
  }
}
