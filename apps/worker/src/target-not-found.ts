import type { BrowserSnapshot, NodeTarget } from '@localqa/contracts';
import { actionNodeWindow } from './observation-window.js';

export const RECENT_SNAPSHOT_LIMIT = 4;

// A test ID and even the frame prefix can contain arbitrary page text.
function nodeIdShape(id: string) {
  if (id.startsWith('testid_')) return 'testid_prefix';
  const generated = /^(?:main|frame-\d+-.+)_(node|text)_\d+$/su.exec(id);
  if (generated)
    return generated[1] === 'node' ? 'generated_node' : 'generated_text';
  return id ? 'other' : 'empty';
}

/** Freeze the evidence before recovery. Only diagnostic goes into jobs.result. */
export function missingTarget(
  target: NodeTarget,
  current: BrowserSnapshot,
  recent: ReadonlyMap<string, BrowserSnapshot>,
  denied?: {
    role: string | null;
    name: string | null;
    sourcePageId?: string;
  },
) {
  const history = [
    current,
    ...Array.from(recent.values())
      .reverse()
      .filter((snap) => snap.snapshotId !== current.snapshotId),
  ].slice(0, RECENT_SNAPSHOT_LIMIT);
  const windows = history.map(actionNodeWindow);
  const targetFrameId = target.frameId ?? 'main';
  const sameTarget = (node: { nodeId: string; frameId?: string }) =>
    node.nodeId === target.nodeId && (node.frameId ?? 'main') === targetFrameId;
  const inTargetPage = (snapshot: BrowserSnapshot) =>
    snapshot.pageId === target.pageId;
  const snapshotLag = history.findIndex(
    (snap) => snap.snapshotId === target.snapshotId,
  );
  const inCurrentSnapshot =
    inTargetPage(current) && current.nodes.some(sameTarget);
  const inPriorSnapshots = history
    .slice(1)
    .some((snap) => inTargetPage(snap) && snap.nodes.some(sameTarget));
  const observedLag = windows.findIndex(
    ({ nodes }, i) => inTargetPage(history[i]!) && nodes.some(sameTarget),
  );
  const diagnostic = {
    nodeIdShape: nodeIdShape(target.nodeId),
    snapshotLag: snapshotLag < 0 ? null : snapshotLag,
    inCurrentSnapshot,
    inPriorSnapshots,
    observedLag: observedLag < 0 ? null : observedLag,
    fromOldSnapshot:
      snapshotLag > 0 || (!inCurrentSnapshot && inPriorSnapshots),
    observationTruncated: windows[0]!.truncated,
  };
  const source =
    history[snapshotLag]?.pageId === target.pageId &&
    windows[snapshotLag]?.nodes.some(sameTarget)
      ? snapshotLag
      : observedLag;
  const originals = windows[source]?.nodes.filter(sameTarget);
  const original = originals?.length === 1 ? originals[0] : undefined;
  const label = denied?.name && denied.role ? denied : original;
  function suggest(latest: BrowserSnapshot): NodeTarget | undefined {
    if (
      !label?.name?.trim() ||
      !label.role ||
      original?.sensitive ||
      (denied?.sourcePageId && denied.sourcePageId !== target.pageId) ||
      (snapshotLag >= 0 && history[snapshotLag]!.pageId !== target.pageId) ||
      target.pageId !== current.pageId ||
      latest.pageId !== current.pageId
    )
      return;
    const matches = latest.nodes.filter(
      (node) =>
        node.visible &&
        node.enabled &&
        node.role === label.role &&
        node.name === label.name &&
        (node.frameId ?? 'main') === targetFrameId,
    );
    const node = matches[0];
    if (matches.length !== 1 || !node || node.sensitive) return;
    const { pageId, snapshotId } = latest;
    const { frameId, nodeId } = node;
    if (
      (original && (original.frameId ?? 'main') !== (frameId ?? 'main')) ||
      (snapshotId === target.snapshotId &&
        pageId === target.pageId &&
        (frameId ?? 'main') === targetFrameId &&
        nodeId === target.nodeId) ||
      latest.nodes.some(
        (other) =>
          other !== node &&
          (other.frameId ?? 'main') === (frameId ?? 'main') &&
          other.nodeId === nodeId,
      )
    )
      return;
    return { snapshotId, pageId, frameId, nodeId };
  }
  return {
    diagnostic,
    feedback(latest: BrowserSnapshot) {
      const suggestedTarget = suggest(latest);
      const guidance = [
        !diagnostic.inCurrentSnapshot && !diagnostic.inPriorSnapshots
          ? '就本任务最近的观察而言，该 nodeId 不在任何观察里，只能使用最新观察中的 nodeId。'
          : '',
        diagnostic.fromOldSnapshot
          ? '目标引用了旧快照或旧节点，请从最新观察重新选择。'
          : '',
        diagnostic.observationTruncated || actionNodeWindow(latest).truncated
          ? '观察被截断，可先滚动或聚焦相关区域缩小范围，再 observe。'
          : '',
        suggestedTarget
          ? '最新快照有唯一同名同角色的可用节点，suggestedTarget 仅供核对，未自动执行。'
          : '',
      ].join('');
      return guidance ? JSON.stringify({ guidance, suggestedTarget }) : '';
    },
  };
}

export type MissingTarget = ReturnType<typeof missingTarget>;
