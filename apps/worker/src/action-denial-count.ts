import { createHash } from 'node:crypto';
import {
  parseContract,
  type BrowserSnapshot,
  type SnapshotNode,
  type ToolCall,
} from '@localqa/contracts';
import { classifyBusinessWriteTarget } from '@localqa/orchestrator';

/** Task-local, value-free refusal counts. Semantic identity survives fresh
 * snapshot/node ids, but different controls and refusal reasons stay apart. */
export function createActionDenialCounter() {
  const counts = new Map<string, number>();
  return (
    input: unknown,
    snapshot: BrowserSnapshot | null,
    reason: string,
  ): string => {
    let call: ToolCall;
    try {
      call = parseContract('ToolCall', input);
    } catch {
      call = { name: 'observe', args: {} };
    }
    const target = 'target' in call.args ? call.args.target : undefined;
    const node =
      target &&
      snapshot?.nodes.find(
        (node) =>
          node.nodeId === target.nodeId &&
          node.frameId === (target.frameId ?? 'main'),
      );
    const key = JSON.stringify([
      reason,
      snapshot?.displayUrl ?? '',
      target?.frameId ?? 'main',
      node?.role ?? '',
      node?.name ?? target?.nodeId ?? call.name,
    ]);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count < 2
      ? ''
      : `这是本任务同一目标因 ${reason} 第 ${count} 次被拒。动作没有执行；必须换目标或结束并如实说明，不要继续重试这个目标。`;
  };
}

const slotKey = (frame: string, node: string) => JSON.stringify([frame, node]);
const fingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Ignore interface chrome with explicit time/counter semantics. In
// particular do NOT erase arbitrary numbers: order rows, matched totals and
// dates in a filter are part of the experiment the explorer is doing.
const INCIDENTAL_STATUS =
  /^(?:(?:服务器|系统|当前(?:系统)?|本地)时间|倒计时|(?:轮询|刷新|后台)?计数(?:器)?|心跳(?:计数|时间)?|(?:未读(?:消息|通知)|在线(?:用户|人数))(?:数|计数|数量)?|(?:server|system|current|local) (?:time|clock)|countdown|poll count)(?=$|[\s:：=＝（(0-9])/iu;
const INCIDENTAL_BADGE =
  /^(消息(?:中心)?|通知(?:中心)?|未读(?:消息|通知))\s*(?:[:：]\s*|[（(]\s*)?\d+\+?\s*[）)]?$/u;
const withoutChromeBadge = (label: string) =>
  label.replace(INCIDENTAL_BADGE, '$1');
const RESULT_LABEL =
  /^(?:筛选|搜索|查询|检索|匹配)(?:结果|记录)|^找到\S*条记录|^共\s*\d+\s*条/u;
const CONTEXT_ROLES = new Set([
  'dialog',
  'alertdialog',
  'row',
  'cell',
  'listitem',
  'gridcell',
  'rowheader',
  'columnheader',
  'tr',
  'td',
  'th',
]);
const FILTER_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'select',
  'checkbox',
  'radio',
  'switch',
  'option',
]);
const FILTER_INPUTS = new Set([
  'text',
  'search',
  'number',
  'email',
  'tel',
  'url',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
  'checkbox',
  'radio',
]);

function isIncidental(node: SnapshotNode): boolean {
  return (
    node.role === 'timer' ||
    (!node.inputType &&
      [
        'status',
        'statictext',
        'text',
        'span',
        'p',
        'paragraph',
        'listitem',
        'div',
        'time',
      ].includes(node.role) &&
      [node.name, node.text].some((content) =>
        INCIDENTAL_STATUS.test(content.trim()),
      ))
  );
}

function nodeFacts(node: SnapshotNode) {
  const prefix = `${node.frameId}_`;
  const generated = node.nodeId.startsWith(prefix)
    ? /^(node|text)_(\d+)$/.exec(node.nodeId.slice(prefix.length))
    : null;
  const generatedName =
    generated?.[1] === 'node' && node.name === `${node.role}_${generated[2]}`;
  return [
    generated ? null : node.nodeId,
    node.role,
    generatedName ? null : withoutChromeBadge(node.name),
    withoutChromeBadge(node.text),
    node.inputType,
    node.activationLabel === undefined
      ? undefined
      : withoutChromeBadge(node.activationLabel),
    node.nativeFormAction,
    ['button', 'submit', 'reset'].includes(node.inputType ?? '')
      ? node.value
      : undefined,
    node.enabled,
    node.isDangerousMutation === true,
  ];
}

function visibleBusinessState(snapshot: BrowserSnapshot) {
  const page = [snapshot.pageId, snapshot.displayUrl];
  const activations = new Map<
    string,
    { group: string; ordinal: number; visible: boolean; link: string } | null
  >();
  const occurrences = new Map<string, number>();
  const linkOccurrences = new Map<string, number>();
  const scopeByFrame = new Map<string, unknown[]>();
  const progress: unknown[] = [];
  const factsByNode = snapshot.nodes.map(nodeFacts);
  for (const [index, node] of snapshot.nodes.entries()) {
    const key = slotKey(node.frameId, node.nodeId);
    // A generated slot is ordered among identical facts in its frame, not
    // just among the currently visible controls with those facts.
    const group = JSON.stringify([node.frameId, factsByNode[index]]);
    const ordinal = occurrences.get(group) ?? 0;
    occurrences.set(group, ordinal + 1);
    // Keep the existing link identity: native Enter can prove activation of a
    // hidden submitter, and unrelated hidden peers must not renumber a visible link.
    const linkTarget = JSON.stringify([
      node.frameId,
      node.visible,
      factsByNode[index],
    ]);
    const linkOrdinal = linkOccurrences.get(linkTarget) ?? 0;
    linkOccurrences.set(linkTarget, linkOrdinal + 1);
    // Do not let a hidden duplicate make another node's ID look unique.
    activations.set(
      key,
      activations.has(key)
        ? null
        : {
            group,
            ordinal,
            visible: node.visible,
            link: JSON.stringify([linkTarget, linkOrdinal]),
          },
    );
  }
  const linked = (frame: string, id: string | undefined) =>
    id === undefined ? null : (activations.get(slotKey(frame, id)) ?? null);
  for (const [index, node] of snapshot.nodes.entries()) {
    if (!node.visible || isIncidental(node)) continue;
    const related = linked(node.frameId, node.relatedNodeId);
    const detail = [
      factsByNode[index],
      node.value,
      node.placeholder,
      node.invalid === true,
      node.selected === true,
      linked(node.frameId, node.nativeImplicitSubmitNodeId)?.link ?? null,
      related?.visible ? related.link : null,
    ];
    progress.push([node.frameId, detail]);
    // Refusal identity is target-local with a meaningful frame-local scope:
    // modal, filter and result context. It need not be invalidated by every
    // other observable change that lets the explorer make progress.
    if (
      CONTEXT_ROLES.has(node.role) ||
      FILTER_ROLES.has(node.role) ||
      FILTER_INPUTS.has(node.inputType ?? '') ||
      node.selected === true ||
      RESULT_LABEL.test(node.name) ||
      RESULT_LABEL.test(node.text)
    ) {
      const scope = scopeByFrame.get(node.frameId) ?? [];
      scope.push(detail);
      scopeByFrame.set(node.frameId, scope);
    }
  }
  return {
    page,
    activations,
    occurrences,
    scopes: new Map(
      [...scopeByFrame].map(([frame, scope]) => [frame, fingerprint(scope)]),
    ),
    progress: fingerprint([page, progress]),
  };
}

/** Only an actual case-required refusal can seed this task-local cache. */
export function createExploreWriteDenialGuard() {
  const denied = new Set<string>();
  const states = new WeakMap<
    BrowserSnapshot,
    ReturnType<typeof visibleBusinessState>
  >();
  let refusalsWithoutProgress = 0;
  function stateOf(snapshot: BrowserSnapshot) {
    let state = states.get(snapshot);
    if (!state) {
      state = visibleBusinessState(snapshot);
      states.set(snapshot, state);
    }
    return state;
  }
  const targetKey = (call: ToolCall, snapshot: BrowserSnapshot | null) => {
    if (!snapshot) return null;
    // Reuse the grant's classification, never re-interpret a nearby button
    // guess. Both a click and proven native Enter point to the activation
    // control, not the input being focused. The classifier also checks the
    // exact current snapshot/page and that both bindings are unambiguous.
    const activationTarget = classifyBusinessWriteTarget(call, snapshot);
    if (!activationTarget) return null;
    const { node, kind } = activationTarget;
    const { page, activations, occurrences, scopes } = stateOf(snapshot);
    const activation = activations.get(slotKey(node.frameId, node.nodeId));
    return activation == null
      ? null
      : fingerprint([
          page,
          activation.group,
          activation.visible,
          activation.ordinal,
          // If matching slots were added or lost, their ordinals alone no
          // longer distinguish the same controls (e.g. only card two remains).
          occurrences.get(activation.group),
          kind,
          scopes.get(node.frameId),
        ]);
  };
  return {
    alreadyDenied(call: ToolCall, snapshot: BrowserSnapshot | null): boolean {
      if (!denied.size) return false;
      const key = targetKey(call, snapshot);
      return key !== null && denied.has(key);
    },
    remember(call: ToolCall, snapshot: BrowserSnapshot | null): void {
      const key = targetKey(call, snapshot);
      if (key !== null) denied.add(key);
    },
    observedSuccess(
      before: BrowserSnapshot | null,
      after: BrowserSnapshot,
    ): void {
      // Progress is a transition, not freshness of IDs or time. A read can
      // leave state A and return to A, resetting the streak without forgetting
      // the refusal already learned for A.
      if (
        refusalsWithoutProgress &&
        (!before || stateOf(before).progress !== stateOf(after).progress)
      )
        refusalsWithoutProgress = 0;
    },
    recordRefusal(): number {
      return ++refusalsWithoutProgress;
    },
  };
}
