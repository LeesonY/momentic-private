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
type OptionLookup =
  | { kind: 'found'; element: DomElement }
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

/** Runs in the pinned trigger's document. No selectors or JS from the model:
 * only a literal label. Keep the DOM references in a private Playwright handle
 * instead of marking the page, scanning other frames, or using a loose click. */
export function createCustomSelectProbe(approved: DomElement, value: string) {
  const doc = approved.ownerDocument;
  const view = doc.defaultView;
  if (!view || approved.getRootNode() !== doc) return null;
  const win = view;
  const documentUrl = doc.URL;
  const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
  const wanted = normalize(value);
  const textOf = (element: Element) =>
    normalize((element as HTMLElement).innerText ?? element.textContent ?? '');
  if (approved.closest('.el-cascader')) return null;
  const elementSelect = approved.closest('.el-select');
  const antSelect = approved.closest('.ant-select');
  const combo = approved.closest('[role="combobox"]');
  const container = elementSelect ?? antSelect ?? combo;
  if (!container) return null;
  const owner = container;
  const family = elementSelect ? 'element' : antSelect ? 'ant' : 'aria';
  const one = (root: Element, selector: string) => {
    const all = root.querySelectorAll<DomElement>(selector);
    return all.length === 1 ? all[0]! : null;
  };
  const hasElementPlusWrapper =
    family === 'element' && owner.querySelector('.el-select__wrapper') !== null;
  const elementPlusWrapper = hasElementPlusWrapper
    ? one(owner, '.el-select__wrapper')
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

  const elementInput =
    family === 'element' && !elementPlusWrapper
      ? one(owner, 'input.el-input__inner')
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
      : elementInput);

  const clickable =
    family === 'element'
      ? (elementPlusWrapper ?? elementPlusTrigger ?? legacyElementClickable)
      : family === 'ant'
        ? one(owner, '.ant-select-selector, .ant-select-selection')
        : (combo as DomElement);
  if (!clickable) return null;
  const trigger = clickable;
  const hitArea =
    family === 'element'
      ? (elementPlusWrapper ??
        elementPlusTrigger ??
        elementInput?.closest<DomElement>('.el-input') ??
        trigger)
      : trigger;
  const matchesApprovedTarget = () =>
    approved === owner ||
    approved === hitArea ||
    approved === trigger ||
    hitArea.contains(approved) ||
    trigger.contains(approved);
  if (!matchesApprovedTarget()) return null;

  // Only model the single-value interaction. Never toggle a multi-select tag.
  const multiselect = () =>
    owner.matches('.ant-select-multiple, .is-multiple, .el-select--multiple') ||
    owner.querySelector(
      '.is-multiple, .el-select__tags, .el-select__tags-text, .el-tag, [aria-multiselectable="true"]',
    ) !== null;
  const popupSelector =
    family === 'element'
      ? '.el-select-dropdown'
      : family === 'ant'
        ? '.ant-select-dropdown'
        : '[role="listbox"]';
  const rowSelector =
    family === 'element'
      ? '.el-select-dropdown__item'
      : family === 'ant'
        ? '.ant-select-item-option, .ant-select-dropdown-menu-item'
        : '[role="option"]';
  const visible = (node: Element) => {
    const rect = node.getBoundingClientRect();
    if (
      !node.isConnected ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      node.closest('[hidden], [inert]') ||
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
  const ownerSelector =
    family === 'element'
      ? '.el-select'
      : family === 'ant'
        ? '.ant-select'
        : '[role="combobox"]';
  const triggerIntact = () =>
    doc.URL === documentUrl &&
    owner.isConnected &&
    owner.contains(approved) &&
    matchesApprovedTarget() &&
    trigger.closest(ownerSelector) === owner &&
    visible(trigger);
  const belongsHere = (popup: Element) => {
    const container = popup.closest(ownerSelector);
    return !container || container === owner;
  };
  // Element UI 2.x mounts the popper under this component, then moves that
  // very node to body. Pin local nodes before opening; a concurrently opened
  // popup in body is not an ownership signal.
  const localPopups = new Set(
    Array.from(owner.querySelectorAll(popupSelector)).filter(belongsHere),
  );
  const preexistingBodyPopups =
    family === 'element'
      ? new Set(Array.from(doc.querySelectorAll(popupSelector)).filter(visible))
      : null;
  const showsOpen = () => {
    const expanded = [
      owner,
      trigger,
      hitArea,
      ...owner.querySelectorAll(
        '[role="combobox"], input, .select-trigger, .el-tooltip__trigger',
      ),
    ].map((element) => element.getAttribute('aria-expanded'));
    if (expanded.includes('true')) return true;
    if (expanded.includes('false')) return false;
    return (
      (family === 'ant' && owner.matches('.ant-select-open')) ||
      // Element Plus 2.0-2.4 and Element UI mark an open list on the .el-input
      // root. .el-input__wrapper.is-focus only says the input has focus, which
      // Element Plus keeps right after a pick while the list is closed.
      (family === 'element' &&
        !elementPlusWrapper &&
        (hitArea.matches('.is-focus') ||
          owner.querySelector('.el-input.is-focus') !== null))
    );
  };
  const initiallyShowsOpen = showsOpen();

  function ownedPopups() {
    // Ant's aria-controls can name the virtual list's hidden ARIA mirror, and
    // Element Plus's aria-controls/aria-owns names the teleported #el-id-* ul
    // (or outer .el-popper). Resolve the enclosing/contained dropdown container.
    const controls = [
      owner,
      trigger,
      hitArea,
      ...owner.querySelectorAll(
        '[role="combobox"], input, .select-trigger, .el-tooltip__trigger',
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
      for (const id of ids) {
        const linked = doc.querySelectorAll(`#${win.CSS.escape(id)}`);
        if (linked.length > 1)
          return { owned: true, ambiguous: true, popups: [] };
        const node = linked[0];
        const layer = node
          ? (node.closest(popupSelector) ?? one(node, popupSelector))
          : null;
        if (layer && belongsHere(layer)) popups.add(layer);
      }
      // A declared but missing link must not fall back to another open list.
      return { owned: true, ambiguous: false, popups: [...popups] };
    }
    if (family === 'element') {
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
            return { owned: true, ambiguous: true, popups: [] };
          const node = linked[0];
          const popper =
            node?.closest('.el-select__popper, .el-select-dropdown') ??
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
            popups: [...describedPopups],
          };
        }
      }
    }
    for (const popup of owner.querySelectorAll(popupSelector))
      if (belongsHere(popup)) localPopups.add(popup);
    const candidates = [...localPopups].filter(
      (popup) =>
        popup.ownerDocument === doc &&
        popup.matches(popupSelector) &&
        belongsHere(popup),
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
    if (candidates.length === 0 && family === 'element') {
      const visibleBodyPopups = Array.from(
        doc.querySelectorAll(popupSelector),
      ).filter(
        (popup) =>
          popup.ownerDocument === doc && belongsHere(popup) && visible(popup),
      );
      const newlyVisible = visibleBodyPopups.filter(
        (popup) => !preexistingBodyPopups?.has(popup),
      );
      const teleported =
        newlyVisible.length > 0
          ? newlyVisible
          : initiallyShowsOpen
            ? visibleBodyPopups
            : [];
      if (teleported.length > 1)
        return { owned: true, ambiguous: true, popups: [] };
      if (teleported.length === 1)
        return { owned: true, ambiguous: false, popups: teleported };
    }
    return {
      owned: candidates.length > 0,
      ambiguous: false,
      popups: candidates,
    };
  }

  function displayValue(): string | null {
    if (!triggerIntact()) return null;
    if (elementPlusWrapper) {
      if (
        !elementPlusWrapper.querySelector(
          '.el-select__selection, .el-select__selected-item, .el-select__placeholder',
        )
      )
        return null;
      const labels = Array.from(
        elementPlusWrapper.querySelectorAll(
          '.el-select__selected-item:not(.el-select__input-wrapper), .el-select__placeholder:not(.el-select__selected-item)',
        ),
      ).filter(
        (item) => !item.matches('.is-transparent, .is-hidden') && visible(item),
      );
      return labels.length > 1 ? null : labels[0] ? textOf(labels[0]) : '';
    }
    if (family === 'element')
      return elementInput
        ? normalize((elementInput as HTMLInputElement).value)
        : null;
    if (trigger.localName === 'input')
      return normalize((trigger as HTMLInputElement).value);
    if (family === 'ant') {
      const labels = Array.from(
        trigger.querySelectorAll(
          '.ant-select-selection-item, .ant-select-selection-selected-value',
        ),
      ).filter(visible);
      return labels.length > 1 ? null : labels[0] ? textOf(labels[0]) : '';
    }
    // Generic comboboxes expose a value on the input or as the trigger's
    // own label. The text of an inline list is not a change to its value.
    if (trigger.querySelector(popupSelector)) return null;
    return textOf(trigger);
  }
  // Element Plus marks a multiple select on its dropdown, not on the root,
  // until a tag is chosen.
  const multiplePopup = (popup: Element) =>
    popup.matches('.is-multiple') ||
    popup.getAttribute('aria-multiselectable') === 'true' ||
    popup.querySelector('[aria-multiselectable="true"]') !== null;
  const original = displayValue();
  if (original === null || multiselect()) return null;
  const initiallyOwned = ownedPopups();
  if (family === 'aria' && !initiallyOwned.owned) return null;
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
    const rows = popup.querySelectorAll<DomElement>(rowSelector);
    if (rows.length > 3000) return { kind: 'scan_limit', element: null };
    let match: DomElement | null = null;
    for (const row of rows) {
      if (row.closest(popupSelector) !== popup) continue;
      const label =
        family === 'ant'
          ? (row.querySelector('.ant-select-item-option-content') ?? row)
          : row;
      if (
        textOf(label) !== wanted ||
        !visible(row) ||
        (label !== row && !visible(label))
      )
        continue;
      if (match) return { kind: 'option_ambiguous', element: null };
      match = row;
    }
    return match
      ? disabled(match)
        ? { kind: 'disabled', element: null }
        : { kind: 'found', element: match }
      : { kind: 'no_option', element: null };
  }

  // Playwright can click a descendant at the center, and native/ARIA
  // activation can belong to an ancestor. Refuse both.
  function unsafeSurface(phase: 'open' | 'choose', node: DomElement) {
    const activation = 'button, a, label, [role~="button"], [role~="link"]';
    const textInput = (element: Element) =>
      element.localName === 'input' &&
      ['text', 'search'].includes((element as HTMLInputElement).type);
    const sensitive =
      '[data-sensitive="true"], [autocomplete="current-password"], [autocomplete="new-password"], input[type="password"], input[type="hidden"]';
    return Boolean(
      node.parentElement?.closest(activation) ||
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
              'input[role="combobox"],.ant-select-selection-search-input,.ant-select-search__field,.el-select__input,.el-input__inner',
            )
          ),
      ) ||
      ['select', 'textarea'].includes(node.localName),
    );
  }

  function inspectClick(
    phase: 'open' | 'choose',
    node: DomElement,
  ): ActivationCheck {
    if (!visible(node) || !triggerIntact()) return { kind: 'stale' };
    if (
      disabled(node) ||
      disabled(owner) ||
      (elementInput !== null && disabled(elementInput))
    )
      return { kind: 'disabled' };
    if (phase === 'open') {
      if (node !== trigger || showsOpen() || ownedPopups().popups.some(visible))
        return { kind: 'stale' };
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
    }
    if (unsafeSurface(phase, node)) return { kind: 'unsafe' };
    if (phase === 'choose') {
      // Opening may itself reset/change the visible value. Do not credit a
      // subsequent click for a change that was already visible before it.
      const current = displayValue();
      if (current === null || current === wanted || original === wanted)
        return { kind: 'no_change' };
    }
    const text = textOf(node).slice(0, 200);
    return {
      kind: 'safe',
      target: {
        role:
          node.localName === 'button'
            ? 'button'
            : phase === 'choose'
              ? 'option'
              : 'combobox',
        name: normalize(
          node.getAttribute('aria-label') || node.getAttribute('title') || text,
        ).slice(0, 200),
        text,
      },
    };
  }
  // Pointer actionability waits happen *after* the preflight. Keep a capture
  // guard through dispatch so a row cannot grow a submit child (or become an
  // ambiguous match) under the pointer after we checked it. Restored as soon
  // as the click settles; this isn't a general interposition on page scripts.
  function guardClick(
    phase: 'open' | 'choose',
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
            !event.composedPath().includes(node) ||
            !triggerIntact() ||
            !visible(node)
          )
            refused = 'stale';
          else if (!checked || (phase === 'choose' && event.type === 'click')) {
            const live = inspectClick(phase, node);
            if (live.kind !== 'safe') refused = live.kind;
            else if (
              live.target.role !== expected.role ||
              live.target.name !== expected.name ||
              live.target.text !== expected.text
            )
              refused = 'stale';
            checked = true;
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
    inspectClick,
    guardClick,
    applied: () => wanted !== original && displayValue() === wanted,
    // Whether this control's list shows now. Read-only, for closing a list
    // this action opened before it reports a failure.
    isOpen: (): boolean => {
      try {
        return showsOpen() || ownedPopups().popups.some(visible);
      } catch {
        return false;
      }
    },
    // The select's own text input: Escape there closes a dropdown this
    // action opened, without clicking anything else on the page.
    dismissTarget: (): DomElement | null =>
      trigger.localName === 'input'
        ? trigger
        : (elementInput ??
          one(
            owner,
            'input[role="combobox"], input.el-select__input, input.ant-select-selection-search-input',
          )),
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
  const deadline = Date.now() + 6500;
  const probe = await approved.evaluateHandle(createCustomSelectProbe, value);
  const pause = () => delay(75, undefined, { signal: options.signal });
  // A list this call opened is closed again when the call fails, so it cannot
  // cover the fields below it (the next click on one of them would wait for
  // its full timeout). Only Escape on the select's own input is used; nothing
  // else on the page is clicked, and a list that was open before stays open.
  let openAttempted = false;
  const isOpen = () =>
    probe.evaluate((state) => state?.isOpen() ?? false).catch(() => false);
  async function closeWhatThisCallOpened(): Promise<boolean> {
    if (!openAttempted || options.signal?.aborted) return true;
    if (!(await isOpen())) return true;
    const handle = await probe.evaluateHandle((state) =>
      state!.dismissTarget(),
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
      const isCascader = await approved
        .evaluate((element) => Boolean(element.closest('.el-cascader')))
        .catch(() => false);
      return failure(
        CODE.SELECT_TARGET_UNSUPPORTED,
        isCascader
          ? '目标是多级级联选择器（el-cascader），select_option 仅支持单级单选下拉；请使用 click 展开级联面板并逐级点击菜单项。'
          : '目标不是支持的单选下拉控件。',
      );
    }
    async function click(
      phase: 'open' | 'choose',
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
      } finally {
        await handle.dispose().catch(() => {});
      }
    }

    const optionDeadline = Math.min(deadline, Date.now() + 1500);
    for (;;) {
      checkCancelled();
      const match = await probe.evaluateHandle((state) => state!.findOption());
      try {
        const kind = await match.evaluate((result) => result.kind);
        if (kind === 'found') {
          const handle = await match.evaluateHandle((result) => result.element);
          try {
            const element = handle.asElement();
            if (!element) return changed();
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
      await pause();
    }

    const unverified = () =>
      failure(
        CODE.OPTION_NOT_APPLIED,
        '点击后未确认下拉控件的显示值稳定变更为指定选项。',
      );
    if (!(await options.settleAfterClick()).stable) return unverified();
    const valueDeadline = Math.min(deadline, Date.now() + 1200);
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
    if (result.status === 'succeeded' || (await closeWhatThisCallOpened()))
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
