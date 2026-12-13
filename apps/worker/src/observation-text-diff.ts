/**
 * Visible text that one browser action added or removed.
 *
 * An agent only sees the page after its action, so the strongest signal that a
 * field rejected a submit — "请输入账号" appearing under the account box right
 * after the click — looks exactly like a placeholder that was always there.
 * Comparing the two observations makes it explicit.
 *
 * Text is keyed by its own words plus the name of the control it belongs to, not
 * by nodeId: ids are renumbered on every snapshot, and the same message may be
 * remounted under a new id. Both input snapshots are already redacted by the
 * session, so no credential can enter the result.
 */
import type { BrowserSnapshot } from '@localqa/contracts';
import { DIALOG_REPLY_UNCONFIRMED_REASON } from '@localqa/browser';

export interface TextChangeSummary {
  /** Text that is visible only after the action, e.g. "请输入账号（账号框）". */
  appeared: string[];
  /** Text that was visible before the action and is gone after it. */
  disappeared: string[];
}

export interface SelectionChangeSummary {
  /** Controls whose selected state became true after the action, e.g. "button 2". */
  selected: string[];
  /** Controls whose selected state changed from true to false, e.g. "button 1". */
  deselected: string[];
}

/** Roles that carry rendered page text rather than an interactive element. */
const TEXT_ROLES = new Set([
  'statictext',
  'paragraph',
  'label',
  'cell',
  'listitem',
  'alert',
  'status',
  'log',
  'tooltip',
  'heading',
  'h1',
  'definition',
]);

/** Container/hidden roles that never represent an individual selectable item. */
const NON_SELECTABLE_ROLES = new Set([
  'form',
  'dialog',
  'alertdialog',
  'main',
  'region',
  'group',
  'list',
  'navigation',
  'table',
  'iframe',
  'password',
  'hidden',
  'canvas',
]);

/** sinceLastAction and milestone highlights: a detail drawer's fields fit. */
export const MAX_TEXT_CHANGE_ITEMS = 32;
/**
 * One step's line in the action trail and its action observation. A report
 * carries up to 30 of these lines; at 32 items each they crowd the final page
 * and the milestones out of the report budget.
 */
export const TRAIL_TEXT_CHANGE_ITEMS = 8;
export const MAX_SELECTION_CHANGE_ITEMS = 16;
export const MAX_SORT_CHANGE_ITEMS = 6;
const TEXT_LIMIT = 80;
const OWNER_LIMIT = 40;
const SELECTION_LABEL_LIMIT = 60;
const SORT_LABEL_LIMIT = 40;
const SORT_VALUE_LIMIT = 40;
const SORT_VALUE_PREFIX = /^排序：/;
const DEFAULT_SORT_VALUE = '排序：默认';
const NON_SORT_HEADER_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'textarea',
  'spinbutton',
  'password',
  'hidden',
  'checkbox',
  'radio',
]);

const clip = (value: string, max: number) => {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** text + owner key -> "text（owner）" as the model should read it. */
function textKeys(snapshot: BrowserSnapshot | null): Map<string, string> {
  const keys = new Map<string, string>();
  if (!snapshot) return keys;
  const byNodeId = new Map(
    snapshot.nodes.map((node) => [node.nodeId, node] as const),
  );
  for (const node of snapshot.nodes) {
    if (!node.visible || node.sensitive || !TEXT_ROLES.has(node.role)) continue;
    const text = clip(
      node.role === 'definition'
        ? `${node.name}=${node.text}`
        : node.role === 'heading' || node.role === 'h1'
          ? node.text
          : node.name || node.text,
      TEXT_LIMIT,
    );
    if (!text) continue;
    const owner = node.relatedNodeId
      ? byNodeId.get(node.relatedNodeId)?.name.trim()
      : undefined;
    const ownerLabel = owner ? clip(owner, OWNER_LIMIT) : '';
    const key = `${ownerLabel}\u0000${text}`;
    keys.set(key, ownerLabel ? `${text}（${ownerLabel}）` : text);
  }
  return keys;
}

function collect(
  difference: Iterable<[string, string]>,
  maxItems = MAX_TEXT_CHANGE_ITEMS,
): {
  items: string[];
  dropped: number;
} {
  const all = [...difference].map(([, label]) => label);
  if (all.length > maxItems)
    return {
      items: [
        ...all.slice(0, maxItems),
        `…（另有 ${all.length - maxItems} 条）`,
      ],
      dropped: all.length - maxItems,
    };
  return { items: all, dropped: 0 };
}

/**
 * What the action changed on screen, in words. Returns null when nothing
 * readable appeared or disappeared, so an ordinary action stays quiet.
 */
export function textChanges(
  before: BrowserSnapshot | null,
  after: BrowserSnapshot | null,
  maxItems = MAX_TEXT_CHANGE_ITEMS,
): TextChangeSummary | null {
  if (!before || !after) return null;
  const previous = textKeys(before);
  const next = textKeys(after);
  const appeared = collect(
    [...next].filter(([key]) => !previous.has(key)),
    maxItems,
  ).items;
  const disappeared = collect(
    [...previous].filter(([key]) => !next.has(key)),
    maxItems,
  ).items;
  if (!appeared.length && !disappeared.length) return null;
  return { appeared, disappeared };
}

// CSS flyouts often contain plain buttons or links, absent from textKeys.
// Compare visible occurrences, including duplicate names, before clipping.
const POINTER_ROLES =
  /^(?:menu(?:item(?:radio|checkbox)?)?|option|listbox|dialog|alertdialog|tooltip|button|link|listitem)$/;
export function visibilityChanges(
  action: string,
  before: BrowserSnapshot | null,
  after: BrowserSnapshot | null,
) {
  if (!before || !after || (action !== 'hover' && action !== 'click'))
    return undefined;
  const visible = (snapshot: BrowserSnapshot) => {
    const keys = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const node of snapshot.nodes) {
      if (!node.visible || node.sensitive || !POINTER_ROLES.test(node.role))
        continue;
      const label = `${node.role} ${node.name || node.text}`
        .replace(/\s+/g, ' ')
        .trim();
      const key = `${node.frameId}\0${label}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      keys.set(`${key}\0${count}`, clip(label, TEXT_LIMIT));
    }
    return keys;
  };
  const previous = visible(before);
  const next = visible(after);
  const delta = (a: Map<string, string>, b: Map<string, string>) =>
    collect(
      [...a].filter(([key]) => !b.has(key)),
      TRAIL_TEXT_CHANGE_ITEMS,
    ).items;
  return {
    appeared: delta(next, previous),
    disappeared: delta(previous, next),
    ...(before.truncated ||
    after.truncated ||
    before.settled === false ||
    after.settled === false
      ? { incomplete: true }
      : {}),
  };
}

interface SelectionEntry {
  role: string;
  label: string;
  selectedCount: number;
}

function selectionState(
  snapshot: BrowserSnapshot | null,
): Map<string, SelectionEntry> {
  const entries = new Map<string, SelectionEntry>();
  if (!snapshot) return entries;
  const byNodeId = new Map(
    snapshot.nodes.map((node) => [node.nodeId, node] as const),
  );
  for (const node of snapshot.nodes) {
    if (!node.visible || node.sensitive) continue;
    if (NON_SELECTABLE_ROLES.has(node.role)) continue;
    const related = node.relatedNodeId
      ? byNodeId.get(node.relatedNodeId)
      : undefined;
    // Skip child statictext captions whose owning control is already in the
    // snapshot so a single tab or page button is not counted twice.
    if (
      node.role === 'statictext' &&
      related &&
      related.visible &&
      !NON_SELECTABLE_ROLES.has(related.role)
    )
      continue;
    const rawText =
      node.name ||
      node.text ||
      (node.ariaPageNumber ? `第 ${node.ariaPageNumber} 页` : '');
    const rawLabel = clip(rawText, SELECTION_LABEL_LIMIT);
    const owner = related?.name.trim();
    const ownerLabel =
      owner && owner !== rawText.trim() ? clip(owner, OWNER_LIMIT) : '';
    if (!rawLabel && !ownerLabel) continue;
    const head =
      node.role === 'statictext'
        ? rawLabel
        : rawLabel
          ? `${node.role} ${rawLabel}`
          : node.role;
    const label = ownerLabel ? `${head}（${ownerLabel}）` : head;
    const key = `${node.frameId}\u0000${node.role}\u0000${ownerLabel}\u0000${rawLabel}`;
    const existing = entries.get(key);
    if (existing) {
      if (node.selected) existing.selectedCount += 1;
    } else {
      entries.set(key, {
        role: node.role,
        label,
        selectedCount: node.selected ? 1 : 0,
      });
    }
  }
  return entries;
}

/** Visible controls currently marked selected=true in a snapshot, bounded. */
export function selectedLabels(
  snapshot: BrowserSnapshot | null,
  maxItems = MAX_SELECTION_CHANGE_ITEMS,
): string[] {
  const state = selectionState(snapshot);
  const selected = [...state].filter(([, entry]) => entry.selectedCount > 0);
  return collect(
    selected.map(([key, entry]) => [key, entry.label] as [string, string]),
    maxItems,
  ).items;
}

/**
 * Controls whose `selected` boolean state changed between two observations
 * (pagination page numbers, tabs, options, radios, menuitemradios, checkboxes).
 * Returns null when selection did not change so ordinary steps stay quiet.
 */
export function selectionChanges(
  before: BrowserSnapshot | null,
  after: BrowserSnapshot | null,
): SelectionChangeSummary | null {
  if (!before || !after) return null;
  const previous = selectionState(before);
  const next = selectionState(after);
  const nextSelectedRoles = new Set(
    [...next.values()]
      .filter((entry) => entry.selectedCount > 0)
      .map((entry) => entry.role),
  );
  const gained: Array<[string, string]> = [];
  for (const [key, entry] of next) {
    if (entry.selectedCount > (previous.get(key)?.selectedCount ?? 0))
      gained.push([key, entry.label]);
  }
  const lost: Array<[string, string]> = [];
  for (const [key, entry] of previous) {
    const afterEntry = next.get(key);
    if (
      entry.selectedCount > (afterEntry?.selectedCount ?? 0) &&
      (afterEntry !== undefined || nextSelectedRoles.has(entry.role))
    )
      lost.push([key, entry.label]);
  }
  if (!gained.length && !lost.length) return null;
  return {
    selected: collect(gained, MAX_SELECTION_CHANGE_ITEMS).items,
    deselected: collect(lost, MAX_SELECTION_CHANGE_ITEMS).items,
  };
}

interface SortHeaderEntry {
  label: string;
  value: string | null;
}

function sortHeaderState(
  snapshot: BrowserSnapshot | null,
): Map<string, SortHeaderEntry> {
  const entries = new Map<string, SortHeaderEntry>();
  if (!snapshot) return entries;
  for (const node of snapshot.nodes) {
    if (!node.visible || node.sensitive) continue;
    if (NON_SORT_HEADER_ROLES.has(node.role)) continue;
    // Prefer rendered column header text over a data-testid carried in node.name
    // so a <th data-testid="..."> and its inner statictext deduplicate cleanly.
    const label = clip(node.text || node.name, SORT_LABEL_LIMIT);
    if (!label) continue;
    const rawValue =
      typeof node.value === 'string'
        ? node.value.replace(/\s+/g, ' ').trim()
        : '';
    const sortValue = SORT_VALUE_PREFIX.test(rawValue)
      ? clip(rawValue, SORT_VALUE_LIMIT)
      : null;
    const key = `${node.frameId ?? 'main'}\u0000${label}`;
    const existing = entries.get(key);
    if (!existing) {
      entries.set(key, { label, value: sortValue });
    } else if (sortValue !== null) {
      if (
        existing.value === null ||
        (existing.value === DEFAULT_SORT_VALUE &&
          sortValue !== DEFAULT_SORT_VALUE)
      ) {
        existing.value = sortValue;
      }
    }
  }
  return entries;
}

/**
 * Table column sort direction transitions between two observations, e.g.
 * ["更新时间：排序：降序 → 排序：默认"]. Returns null when no sortable header
 * changed direction so ordinary steps stay quiet.
 */
export function describeSortChanges(
  before: BrowserSnapshot | null,
  after: BrowserSnapshot | null,
): string[] | null {
  if (!before || !after) return null;
  const previous = sortHeaderState(before);
  const next = sortHeaderState(after);
  const changes: string[] = [];
  for (const [key, afterEntry] of next) {
    const beforeEntry = previous.get(key);
    if (!beforeEntry) continue;
    const beforeVal = beforeEntry.value;
    const afterVal = afterEntry.value;
    if (beforeVal === afterVal) continue;
    if (beforeVal !== null && afterVal !== null) {
      changes.push(`${afterEntry.label}：${beforeVal} → ${afterVal}`);
    } else if (
      beforeVal === null &&
      afterVal !== null &&
      afterVal !== DEFAULT_SORT_VALUE
    ) {
      changes.push(`${afterEntry.label}：无 → ${afterVal}`);
    } else if (
      beforeVal !== null &&
      beforeVal !== DEFAULT_SORT_VALUE &&
      afterVal === null
    ) {
      changes.push(`${afterEntry.label}：${beforeVal} → 无`);
    }
    if (changes.length >= MAX_SORT_CHANGE_ITEMS) break;
  }
  return changes.length > 0 ? changes : null;
}

/**
 * Where keyboard focus is, in words: the focused control's own name (falling
 * back to its role), or null when the page itself has no focused control.
 */
export function focusLabel(snapshot: BrowserSnapshot | null): string | null {
  if (!snapshot) return null;
  const focused = snapshot.nodes.filter((node) => node.focused && node.visible);
  // A child frame's control is more specific than the iframe that hosts it.
  const node =
    focused.find((entry) => entry.role !== 'iframe') ?? focused[0] ?? null;
  if (!node) return null;
  return clip(node.name || node.text || node.role, 60) || node.role;
}

export interface FocusChange {
  from: string | null;
  to: string | null;
}

/** Focus moving between two observations; null when it did not move. */
export function focusChange(
  before: BrowserSnapshot | null,
  after: BrowserSnapshot | null,
): FocusChange | null {
  if (!before || !after) return null;
  const from = focusLabel(before);
  const to = focusLabel(after);
  if (from === to) return null;
  return { from, to };
}

/** How the trail names an action, so the line reads like the report's prose. */
const ACTION_VERBS: Record<string, string> = {
  click: '点击',
  hover: '悬停',
  type_text: '输入',
  select_option: '选择',
  press: '按键',
  navigate: '打开',
  scroll: '滚动',
  wait_for: '等待',
  switch_page: '切换标签页',
};

/** A native dialog as the snapshot records it. */
export interface DialogNote {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  outcome: 'accepted' | 'dismissed';
  reason: string;
}

/** Both model views use unknown, not the snapshot contract's dismissed fallback. */
export function dialogOutcome(
  dialog: DialogNote,
): DialogNote['outcome'] | 'unknown' {
  return dialog.reason === DIALOG_REPLY_UNCONFIRMED_REASON
    ? 'unknown'
    : dialog.outcome;
}

const DIALOG_LABEL: Record<DialogNote['type'], string> = {
  alert: '提示框',
  confirm: '确认框',
  prompt: '输入框',
  beforeunload: '离开页面确认',
};

const REPLY_LABEL = {
  accepted: '已确定',
  dismissed: '已取消',
  unknown: '答复未确认',
} as const;

/** One trail line: 「弹出确认框「确定删除？」→ 已取消（…）」 */
export function dialogLine(
  dialogs: readonly DialogNote[] | undefined,
  shorten?: (text: string, field: 'message' | 'reason') => string,
): string | null {
  if (!dialogs?.length) return null;
  return dialogs
    .map((dialog) => {
      const message = clip(dialog.message, 120);
      const shownMessage = shorten ? shorten(message, 'message') : message;
      const reason = shorten ? shorten(dialog.reason, 'reason') : dialog.reason;
      return `弹出${DIALOG_LABEL[dialog.type]}「${shownMessage}」→ ${REPLY_LABEL[dialogOutcome(dialog)]}（${reason}）`;
    })
    .join('；');
}

/** One trail line for the report: 「按键后焦点：账号 → 密码」 */
export function focusChangeLine(
  action: string,
  change: FocusChange | null,
): string | null {
  if (!change) return null;
  const verb = ACTION_VERBS[action] ?? action;
  const from = change.from ?? '无';
  const to = change.to ?? '无';
  return `${verb}后焦点：${from} → ${to}`;
}

/** One trail line for the report: 「点击后新出现：请输入账号（账号框）」 */
export function textChangeLine(
  action: string,
  changes: TextChangeSummary | null,
): string | null {
  if (!changes) return null;
  const parts: string[] = [];
  if (changes.appeared.length)
    parts.push(`新出现：${changes.appeared.join('、')}`);
  if (changes.disappeared.length)
    parts.push(`消失：${changes.disappeared.join('、')}`);
  const verb = ACTION_VERBS[action] ?? action;
  return parts.length ? `${verb}后${parts.join('；')}` : null;
}

/** One trail line for the report: 「点击后选中：button 2；取消选中：button 1」 */
export function selectionChangeLine(
  action: string,
  changes: SelectionChangeSummary | null,
): string | null {
  if (!changes) return null;
  const parts: string[] = [];
  if (changes.selected.length)
    parts.push(`选中：${changes.selected.join('、')}`);
  if (changes.deselected.length)
    parts.push(`取消选中：${changes.deselected.join('、')}`);
  const verb = ACTION_VERBS[action] ?? action;
  return parts.length ? `${verb}后${parts.join('；')}` : null;
}
