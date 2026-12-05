import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  Finding,
  ProjectFindingPage,
  ProjectFindingRow,
  ZentaoBugPreview,
} from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { useApp } from '../../state/AppContext.tsx';
import { Alert } from '../ui/Alert.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';
import { StatusBadge } from '../ui/Badge.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { Modal } from '../ui/Modal.tsx';
import { Section } from '../ui/Section.tsx';
import { ZentaoBugModal } from './ZentaoBugModal.tsx';
import {
  FindingRetestNotice,
  FindingRetestsSection,
  useFindingRetest,
} from './FindingRetestsSection.tsx';
import {
  earlierLink,
  findingStatusLabel,
  reviewStateLabel,
  severityLabel,
  triageLabel,
  zentaoBadgeText,
  zentaoStatusLabel,
  type ReviewState,
} from '../session/findingLabels.ts';
import { relativeTime } from '../sessions/sessionMeta.ts';

type QueueDisposition =
  | 'accepted'
  | 'works_as_intended'
  | 'cannot_reproduce'
  | 'duplicate'
  | 'closed';

interface DispositionMeta {
  keyHint: string;
  label: string;
  defaultReason: string;
  buttonClass: string;
}

const DISPOSITION_META: Record<QueueDisposition, DispositionMeta> = {
  accepted: {
    keyHint: 'A',
    label: '确认',
    defaultReason: '审核确认',
    buttonClass: 'btn-primary',
  },
  works_as_intended: {
    keyHint: 'W',
    label: '符合预期',
    defaultReason: '设计如此',
    buttonClass: 'btn-secondary',
  },
  cannot_reproduce: {
    keyHint: 'C',
    label: '无法复现',
    defaultReason: '复现不出来',
    buttonClass: 'btn-secondary',
  },
  duplicate: {
    keyHint: 'D',
    label: '标为重复',
    defaultReason: '重复问题',
    buttonClass: 'btn-secondary',
  },
  closed: {
    keyHint: 'X',
    label: '已修复关闭',
    defaultReason: '已修复',
    buttonClass: 'btn-secondary',
  },
};

export function formatDuplicateReason(
  target: Pick<Finding, 'id' | 'title'>,
): string {
  return `与「${target.title}」(#${target.id}) 重复`;
}

const MAX_UNDO_STACK = 10;
const MAX_EVIDENCE_THUMBS = 8;

interface UndoRecord {
  findingSnapshot: Finding;
  rowSnapshot: ProjectFindingRow;
  previousDisposition: Finding['triageDisposition'];
  actionVersion: number;
  actionDisposition: Finding['triageDisposition'];
}

interface EvidenceThumb {
  artifactId: string;
  url: string;
}

export const SHORTCUT_ITEMS: ReadonlyArray<{
  keys: string;
  description: string;
}> = [
  { keys: 'J / K', description: '切换到下一条 / 上一条问题' },
  { keys: 'A', description: '确认问题（默认理由「审核确认」）' },
  {
    keys: 'W',
    description: '判定为符合预期（默认理由「设计如此」，自动生成知识草稿）',
  },
  { keys: 'C', description: '判定为无法复现（默认理由「复现不出来」）' },
  {
    keys: 'D',
    description: '标为重复问题（可选填重复说明写入理由，默认理由「重复问题」）',
  },
  { keys: 'X', description: '判定为已修复关闭（默认理由「已修复」）' },
  { keys: 'R', description: '对当前问题发起单条重测' },
  { keys: 'Z', description: '撤销上一次判定（最多保留最近 10 次）' },
  {
    keys: 'Enter / Esc',
    description: '提交或取消底部判定理由；确认后按 Enter 提到禅道、按 Esc 跳过',
  },
  { keys: '?', description: '打开 / 关闭快捷键说明' },
];

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  if (el.isContentEditable) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable="true"]')) {
      return true;
    }
  }
  return false;
}

const zentaoPillTone = (status: string | null | undefined): string => {
  if (status === 'resolved') return 'is-success';
  if (status === 'closed') return 'is-muted';
  return 'is-info';
};

const severityBadgeTone = (severity: Finding['severity']): string => {
  switch (severity) {
    case 'critical':
    case 'high':
      return 'badge-danger';
    case 'medium':
      return 'badge-warning';
    case 'low':
      return 'badge-info';
    case 'info':
    default:
      return 'badge-neutral';
  }
};

export interface FindingTriageQueueProps {
  state: ReviewState;
  page: ProjectFindingPage;
  loading?: boolean;
  zentaoEnabled: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onRefreshList: () => Promise<ProjectFindingPage | null>;
  onFindingMutated: (updated: Finding) => void;
}

export const FindingTriageQueue: React.FC<FindingTriageQueueProps> = ({
  state,
  page,
  loading = false,
  zentaoEnabled,
  loadingMore,
  onLoadMore,
  onRefreshList,
  onFindingMutated,
}) => {
  const { currentProject, setRoute } = useApp();

  const [selectedId, setSelectedId] = useState<string | null>(
    () => page.items[0]?.finding.id ?? null,
  );
  const [restoredRow, setRestoredRow] = useState<ProjectFindingRow | null>(
    null,
  );

  // Bottom reason bar state
  const [pendingDisposition, setPendingDisposition] =
    useState<QueueDisposition | null>(null);
  const [duplicateTargetId, setDuplicateTargetId] = useState('');
  const [projectCandidateRows, setProjectCandidateRows] = useState<
    ProjectFindingRow[]
  >([]);
  const [reasonText, setReasonText] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [triageSubmitting, setTriageSubmitting] = useState(false);
  const triageSubmittingRef = useRef(false);
  const reasonInputRef = useRef<HTMLInputElement | null>(null);

  // Undo stack (last 10)
  const [undoStack, setUndoStack] = useState<UndoRecord[]>([]);
  const [undoing, setUndoing] = useState(false);
  const undoingRef = useRef(false);

  // Post-triage banners & modals
  const [zentaoPromptFinding, setZentaoPromptFinding] =
    useState<Finding | null>(null);
  const [knowledgeDraftNotice, setKnowledgeDraftNotice] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [undoWarning, setUndoWarning] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Zentao draft & modal
  const [zentaoDraftLoading, setZentaoDraftLoading] = useState(false);
  const [zentaoModalTargetId, setZentaoModalTargetId] = useState<string | null>(
    null,
  );
  const [zentaoPreview, setZentaoPreview] = useState<ZentaoBugPreview | null>(
    null,
  );

  // Help modal & enlarged screenshot preview
  const [helpOpen, setHelpOpen] = useState(false);
  const [thumbs, setThumbs] = useState<EvidenceThumb[]>([]);
  const [brokenThumbIds, setBrokenThumbIds] = useState<Record<string, boolean>>(
    {},
  );
  const [loadingThumbs, setLoadingThumbs] = useState(false);
  const [enlargedThumb, setEnlargedThumb] = useState<EvidenceThumb | null>(
    null,
  );

  const rowButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  // Clear restored fallback row when switching filter tabs
  useEffect(() => {
    setRestoredRow(null);
  }, [state]);

  const effectiveItems = useMemo(() => {
    if (
      restoredRow &&
      !page.items.some((r) => r.finding.id === restoredRow.finding.id)
    ) {
      return [restoredRow, ...page.items];
    }
    return page.items;
  }, [page.items, restoredRow]);

  useEffect(() => {
    if (effectiveItems.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (
      !selectedId ||
      !effectiveItems.some((r) => r.finding.id === selectedId)
    ) {
      setSelectedId(effectiveItems[0]!.finding.id);
    }
  }, [effectiveItems, selectedId]);

  const selectedIndex = useMemo(() => {
    if (effectiveItems.length === 0) return -1;
    const idx = effectiveItems.findIndex((r) => r.finding.id === selectedId);
    return idx >= 0 ? idx : 0;
  }, [effectiveItems, selectedId]);

  const currentRow =
    selectedIndex >= 0 ? (effectiveItems[selectedIndex] ?? null) : null;
  const currentFinding = currentRow?.finding ?? null;

  const {
    retesting,
    retestNoticeRun,
    retestError,
    retests,
    loadingRetests,
    retestsError,
    triggerRetest,
    refreshRetests,
  } = useFindingRetest(currentFinding?.id ?? null);

  // Scroll selected row into view in left pane
  useEffect(() => {
    if (!currentFinding) return;
    const btn = rowButtonRefs.current[currentFinding.id];
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest' });
    }
  }, [currentFinding?.id]);

  // Reset pending reason bar if active finding changes
  useEffect(() => {
    setPendingDisposition(null);
    setDuplicateTargetId('');
    setReasonText('');
    setReasonError(null);
    setEnlargedThumb(null);
  }, [currentFinding?.id]);

  // Clear cached project-wide duplicate candidates when project changes
  useEffect(() => {
    setProjectCandidateRows([]);
  }, [currentProject?.id]);

  // Load project-wide findings when marking duplicate to assist filling reason text
  useEffect(() => {
    if (
      pendingDisposition !== 'duplicate' ||
      !currentProject?.id ||
      typeof defaultApiClient.listProjectFindings !== 'function'
    ) {
      return;
    }
    let cancelled = false;
    defaultApiClient
      .listProjectFindings(currentProject.id, { state: 'all', limit: 100 })
      .then((res) => {
        if (!cancelled && res?.items) {
          setProjectCandidateRows(res.items);
        }
      })
      .catch(() => {
        // Silently fall back to current queue items.
      });
    return () => {
      cancelled = true;
    };
  }, [pendingDisposition, currentProject?.id]);

  const duplicateCandidates = useMemo(() => {
    if (!currentFinding) return [];
    const seen = new Set<string>([currentFinding.id]);
    const list: Finding[] = [];
    for (const row of effectiveItems) {
      if (!seen.has(row.finding.id)) {
        seen.add(row.finding.id);
        list.push(row.finding);
      }
    }
    for (const row of projectCandidateRows) {
      if (
        !seen.has(row.finding.id) &&
        row.finding.triageDisposition !== 'duplicate'
      ) {
        seen.add(row.finding.id);
        list.push(row.finding);
      }
    }
    return list;
  }, [currentFinding, effectiveItems, projectCandidateRows]);

  // Focus & select reason input when reason bar opens
  useEffect(() => {
    if (!pendingDisposition) return;
    const el = reasonInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [pendingDisposition]);

  // Load screenshot evidence thumbnails for currentFinding with strict URL.revokeObjectURL cleanup
  const evidenceRefsKey = currentFinding?.evidenceRefs.join(',') ?? '';
  useEffect(() => {
    let cancelled = false;
    const createdUrls: string[] = [];
    setThumbs([]);
    setBrokenThumbIds({});
    setEnlargedThumb(null);

    const refs = Array.from(new Set(currentFinding?.evidenceRefs ?? [])).slice(
      0,
      MAX_EVIDENCE_THUMBS,
    );

    if (
      refs.length > 0 &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      setLoadingThumbs(true);
      void Promise.all(
        refs.map(async (artifactId) => {
          try {
            const blob = await defaultApiClient.downloadArtifact(artifactId);
            if (!blob || blob.size === 0) return null;
            if (blob.type && !blob.type.startsWith('image/')) return null;
            const url = URL.createObjectURL(blob);
            if (cancelled) {
              URL.revokeObjectURL(url);
              return null;
            }
            createdUrls.push(url);
            return { artifactId, url };
          } catch {
            return null;
          }
        }),
      ).then((results) => {
        if (cancelled) return;
        setThumbs(
          results.filter((item): item is EvidenceThumb => item !== null),
        );
        setLoadingThumbs(false);
      });
    } else {
      setLoadingThumbs(false);
    }

    return () => {
      cancelled = true;
      if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        for (const url of createdUrls) {
          URL.revokeObjectURL(url);
        }
      }
    };
  }, [currentFinding?.id, evidenceRefsKey]);

  const cancelReasonBar = useCallback(() => {
    setPendingDisposition(null);
    setDuplicateTargetId('');
    setReasonText('');
    setReasonError(null);
    if (
      reasonInputRef.current &&
      typeof document !== 'undefined' &&
      document.activeElement === reasonInputRef.current
    ) {
      reasonInputRef.current.blur();
    }
  }, []);

  const openReasonBar = useCallback(
    (disposition: QueueDisposition) => {
      if (
        !currentFinding ||
        triageSubmittingRef.current ||
        undoingRef.current
      ) {
        return;
      }
      setZentaoPromptFinding(null);
      setActionError(null);
      setUndoWarning(null);
      setReasonError(null);
      setDuplicateTargetId('');
      setPendingDisposition(disposition);
      setReasonText(DISPOSITION_META[disposition].defaultReason);
      if (reasonInputRef.current) {
        reasonInputRef.current.focus();
        reasonInputRef.current.select();
      }
    },
    [currentFinding],
  );

  const handleSelectDuplicateTarget = useCallback(
    (targetId: string) => {
      setDuplicateTargetId(targetId);
      setReasonError(null);
      if (!targetId) {
        setReasonText(DISPOSITION_META.duplicate.defaultReason);
        return;
      }
      const target = duplicateCandidates.find((item) => item.id === targetId);
      if (target) {
        setReasonText(formatDuplicateReason(target));
      }
      if (reasonInputRef.current) {
        reasonInputRef.current.focus();
      }
    },
    [duplicateCandidates],
  );

  const selectNext = useCallback(() => {
    if (effectiveItems.length === 0) return;
    setZentaoPromptFinding(null);
    const nextIdx = Math.min(effectiveItems.length - 1, selectedIndex + 1);
    const target = effectiveItems[nextIdx];
    if (target) setSelectedId(target.finding.id);
  }, [effectiveItems, selectedIndex]);

  const selectPrev = useCallback(() => {
    if (effectiveItems.length === 0) return;
    setZentaoPromptFinding(null);
    const prevIdx = Math.max(0, selectedIndex - 1);
    const target = effectiveItems[prevIdx];
    if (target) setSelectedId(target.finding.id);
  }, [effectiveItems, selectedIndex]);

  const openZentaoModalForFinding = useCallback(
    async (target: Finding) => {
      if (zentaoDraftLoading) return;
      setZentaoPromptFinding(null);
      setZentaoDraftLoading(true);
      setActionError(null);
      try {
        const preview = await defaultApiClient.draftZentaoBug(target.id);
        setZentaoModalTargetId(target.id);
        setZentaoPreview(preview);
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : '生成禅道提交草稿失败，请稍后重试';
        setActionError(message);
      } finally {
        setZentaoDraftLoading(false);
      }
    },
    [zentaoDraftLoading],
  );

  const handleZentaoSubmitted = async (updated: Finding) => {
    setZentaoPreview(null);
    setZentaoModalTargetId(null);
    onFindingMutated(updated);
    if (restoredRow?.finding.id === updated.id) {
      setRestoredRow({ ...restoredRow, finding: updated });
    }
    setActionNotice(
      updated.externalIssue
        ? `已提交到禅道 Bug #${updated.externalIssue.id}`
        : `已提交问题「${updated.title}」到禅道`,
    );
    await onRefreshList();
  };

  const handleCommitReason = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !currentRow ||
      !currentFinding ||
      !pendingDisposition ||
      triageSubmittingRef.current ||
      undoingRef.current
    ) {
      return;
    }

    const trimmedReason = reasonText.trim();
    if (!trimmedReason) {
      setReasonError('请输入判定理由');
      return;
    }

    const targetRow = currentRow;
    const targetFinding = currentFinding;
    const disposition = pendingDisposition;
    const currentIdx = effectiveItems.findIndex(
      (r) => r.finding.id === targetFinding.id,
    );
    const nextCandidateId =
      currentIdx >= 0 && currentIdx + 1 < effectiveItems.length
        ? effectiveItems[currentIdx + 1]!.finding.id
        : null;
    const prevCandidateId =
      currentIdx > 0 ? effectiveItems[currentIdx - 1]!.finding.id : null;

    triageSubmittingRef.current = true;
    setTriageSubmitting(true);
    setReasonError(null);
    setActionError(null);
    setUndoWarning(null);

    try {
      const preview = await defaultApiClient.previewTriage(
        targetFinding.id,
        disposition,
        trimmedReason,
        targetFinding.version,
      );
      const updated = await defaultApiClient.commitTriage(targetFinding.id, {
        expectedVersion: targetFinding.version,
        confirmationToken: preview.confirmationToken,
        disposition: preview.disposition,
        reason: preview.reason,
      });

      setUndoStack((prev) =>
        [
          {
            findingSnapshot: targetFinding,
            rowSnapshot: targetRow,
            previousDisposition: targetFinding.triageDisposition,
            actionVersion: updated.version,
            actionDisposition: updated.triageDisposition,
          },
          ...prev,
        ].slice(0, MAX_UNDO_STACK),
      );

      if (restoredRow?.finding.id === targetFinding.id) {
        setRestoredRow(null);
      }

      if (
        reasonInputRef.current &&
        typeof document !== 'undefined' &&
        document.activeElement === reasonInputRef.current
      ) {
        reasonInputRef.current.blur();
      }
      setPendingDisposition(null);
      setDuplicateTargetId('');
      setReasonText('');
      onFindingMutated(updated);

      if (disposition === 'accepted') {
        if (zentaoEnabled && !updated.externalIssue) {
          setZentaoPromptFinding(updated);
          setKnowledgeDraftNotice(false);
          setActionNotice(null);
        } else {
          setZentaoPromptFinding(null);
          setKnowledgeDraftNotice(false);
          setActionNotice(`已确认问题「${updated.title}」`);
        }
      } else if (disposition === 'works_as_intended') {
        setZentaoPromptFinding(null);
        setKnowledgeDraftNotice(true);
        setActionNotice(null);
      } else {
        setZentaoPromptFinding(null);
        setKnowledgeDraftNotice(false);
        setActionNotice(
          `已将「${updated.title}」判定为「${triageLabel[updated.triageDisposition]}」`,
        );
      }

      const nextPage = await onRefreshList();
      if (nextPage) {
        const ids = new Set(nextPage.items.map((r) => r.finding.id));
        if (nextCandidateId && ids.has(nextCandidateId)) {
          setSelectedId(nextCandidateId);
        } else if (ids.has(updated.id)) {
          setSelectedId(updated.id);
        } else if (prevCandidateId && ids.has(prevCandidateId)) {
          setSelectedId(prevCandidateId);
        } else {
          setSelectedId(nextPage.items[0]?.finding.id ?? null);
        }
      }
    } catch (err) {
      setReasonError(
        err instanceof Error && err.message
          ? err.message
          : '提交审核判定失败，请重试',
      );
    } finally {
      triageSubmittingRef.current = false;
      setTriageSubmitting(false);
    }
  };

  const handleUndo = useCallback(async () => {
    if (
      undoStack.length === 0 ||
      undoingRef.current ||
      triageSubmittingRef.current
    ) {
      return;
    }

    const [entry, ...rest] = undoStack;
    if (!entry) return;

    undoingRef.current = true;
    setUndoing(true);
    setActionError(null);
    setUndoWarning(null);
    setZentaoPromptFinding(null);
    setKnowledgeDraftNotice(false);

    try {
      const latest = await defaultApiClient.getFinding(
        entry.findingSnapshot.id,
      );
      if (
        latest.version !== entry.actionVersion ||
        latest.triageDisposition !== entry.actionDisposition
      ) {
        setUndoWarning('这个问题已被其他人改过，请刷新后再判定');
        return;
      }

      try {
        const preview = await defaultApiClient.previewTriage(
          latest.id,
          entry.previousDisposition,
          '撤销上一次判定',
          latest.version,
        );
        const reverted = await defaultApiClient.commitTriage(latest.id, {
          expectedVersion: latest.version,
          confirmationToken: preview.confirmationToken,
          disposition: entry.previousDisposition,
          reason: '撤销上一次判定',
        });

        let nextUndoStack = rest;
        const previousSameFindingIndex = rest.findIndex(
          (record) => record.findingSnapshot.id === reverted.id,
        );
        if (previousSameFindingIndex >= 0) {
          const previousRecord = rest[previousSameFindingIndex]!;
          if (previousRecord.actionDisposition === reverted.triageDisposition) {
            nextUndoStack = rest.map((record, index) =>
              index === previousSameFindingIndex
                ? { ...record, actionVersion: reverted.version }
                : record,
            );
          } else {
            setUndoWarning(
              '较早的撤销记录与恢复后的状态不一致，已移除该问题的过期撤销记录',
            );
            nextUndoStack = rest.filter(
              (record) => record.findingSnapshot.id !== reverted.id,
            );
          }
        }
        setUndoStack(nextUndoStack);
        setRestoredRow(null);
        onFindingMutated(reverted);

        const nextPage = await onRefreshList();
        if (nextPage?.items.some((r) => r.finding.id === reverted.id)) {
          setSelectedId(reverted.id);
        }
        setActionNotice(
          `已撤销对「${reverted.title}」的判定（恢复为「${triageLabel[reverted.triageDisposition]}」）`,
        );
      } catch (innerErr) {
        setActionError(
          innerErr instanceof Error && innerErr.message
            ? `撤销失败：${innerErr.message}`
            : '撤销上一次判定失败，请稍后重试',
        );
      }
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? `读取待撤销问题失败：${err.message}`
          : '读取待撤销问题失败，请稍后重试',
      );
    } finally {
      undoingRef.current = false;
      setUndoing(false);
    }
  }, [undoStack, onFindingMutated, onRefreshList]);

  const handlersRef = useRef({
    zentaoPreview,
    enlargedThumb,
    helpOpen,
    zentaoPromptFinding,
    pendingDisposition,
    currentFinding,
    selectNext,
    selectPrev,
    openReasonBar,
    cancelReasonBar,
    triggerRetest,
    handleUndo,
    openZentaoModalForFinding,
  });
  handlersRef.current = {
    zentaoPreview,
    enlargedThumb,
    helpOpen,
    zentaoPromptFinding,
    pendingDisposition,
    currentFinding,
    selectNext,
    selectPrev,
    openReasonBar,
    cancelReasonBar,
    triggerRetest,
    handleUndo,
    openZentaoModalForFinding,
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;

      const h = handlersRef.current;

      // Modal overlays capture keyboard; never run queue shortcuts behind them.
      if (h.zentaoPreview || h.enlargedThumb) return;

      if (h.helpOpen) {
        if (event.key === '?') {
          event.preventDefault();
          setHelpOpen(false);
        }
        return;
      }

      if (event.key === '?') {
        event.preventDefault();
        setHelpOpen(true);
        return;
      }

      if (h.zentaoPromptFinding) {
        if (event.key === 'Enter') {
          event.preventDefault();
          void h.openZentaoModalForFinding(h.zentaoPromptFinding);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setZentaoPromptFinding(null);
          return;
        }
      }

      if (event.key === 'Escape') {
        if (h.pendingDisposition) {
          event.preventDefault();
          h.cancelReasonBar();
        }
        return;
      }

      if (event.shiftKey) return;

      const key = event.key.toLowerCase();
      if (key === 'j') {
        event.preventDefault();
        h.selectNext();
      } else if (key === 'k') {
        event.preventDefault();
        h.selectPrev();
      } else if (key === 'a') {
        event.preventDefault();
        h.openReasonBar('accepted');
      } else if (key === 'w') {
        event.preventDefault();
        h.openReasonBar('works_as_intended');
      } else if (key === 'c') {
        event.preventDefault();
        h.openReasonBar('cannot_reproduce');
      } else if (key === 'd') {
        event.preventDefault();
        h.openReasonBar('duplicate');
      } else if (key === 'x') {
        event.preventDefault();
        h.openReasonBar('closed');
      } else if (key === 'r') {
        event.preventDefault();
        if (h.currentFinding) {
          void h.triggerRetest();
        }
      } else if (key === 'z') {
        event.preventDefault();
        void h.handleUndo();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const openFullDetail = (finding: Finding) => {
    setRoute('finding-detail', {
      findingId: finding.id,
      runId: finding.runId,
      from: 'findings',
    });
  };

  const visibleThumbs = thumbs.filter((t) => !brokenThumbIds[t.artifactId]);
  const link = currentFinding ? earlierLink(currentFinding) : null;

  return (
    <div className="stack stack-sm" data-testid="finding-triage-queue">
      {/* Queue shortcut hint & toolbar */}
      <div
        className="card"
        style={{
          padding: '8px 12px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 'var(--space-2)',
        }}
        data-testid="queue-shortcuts-bar"
      >
        <div className="row row-wrap text-xs muted" style={{ gap: '6px 12px' }}>
          <span>
            <kbd>J</kbd>/<kbd>K</kbd> 下一条/上一条
          </span>
          <span>
            <kbd>A</kbd> 确认
          </span>
          <span>
            <kbd>W</kbd> 符合预期
          </span>
          <span>
            <kbd>C</kbd> 无法复现
          </span>
          <span>
            <kbd>D</kbd> 标为重复
          </span>
          <span>
            <kbd>X</kbd> 已修复关闭
          </span>
          <span>
            <kbd>R</kbd> 重测
          </span>
          <span>
            <kbd>Z</kbd> 撤销
          </span>
          <span>
            <kbd>?</kbd> 快捷键说明
          </span>
        </div>
        <div className="btn-group">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={undoStack.length === 0 || undoing || triageSubmitting}
            onClick={() => void handleUndo()}
            data-testid="btn-queue-undo"
          >
            <AppIcon name="rotate-ccw" size={13} />
            {undoing
              ? '撤销中…'
              : `撤销上一次判定${undoStack.length > 0 ? ` (${undoStack.length})` : ''}`}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setHelpOpen(true)}
            data-testid="btn-queue-shortcuts-help"
          >
            <AppIcon name="info" size={13} />
            快捷键 (?)
          </button>
        </div>
      </div>

      {/* Post-A Zentao prompt */}
      {zentaoPromptFinding && (
        <Alert
          tone="info"
          role="status"
          testId="queue-zentao-prompt"
          action={
            <div className="btn-group">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={zentaoDraftLoading}
                onClick={() =>
                  void openZentaoModalForFinding(zentaoPromptFinding)
                }
                data-testid="btn-queue-zentao-prompt-confirm"
              >
                <AppIcon name="send" size={12} />
                {zentaoDraftLoading ? '准备中…' : '提到禅道 (Enter)'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setZentaoPromptFinding(null)}
                data-testid="btn-queue-zentao-prompt-skip"
              >
                跳过 (Esc)
              </button>
            </div>
          }
        >
          已确认问题：按 <kbd>Enter</kbd> 提到禅道，按 <kbd>Esc</kbd> 跳过（
          <span className="strong">{zentaoPromptFinding.title}</span>）
        </Alert>
      )}

      {/* Post-W knowledge draft notice */}
      {knowledgeDraftNotice && (
        <Alert
          tone="success"
          role="status"
          testId="queue-knowledge-draft-notice"
          action={
            <div className="btn-group">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setRoute('knowledge')}
                data-testid="btn-queue-go-knowledge"
              >
                <AppIcon name="book" size={12} />
                前往知识库
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setKnowledgeDraftNotice(false)}
              >
                关闭
              </button>
            </div>
          }
        >
          已生成知识草稿，可在项目知识库中批准后对后续测试生效。
        </Alert>
      )}

      {actionNotice && (
        <Alert
          tone="success"
          role="status"
          testId="queue-action-notice"
          action={
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setActionNotice(null)}
            >
              关闭
            </button>
          }
        >
          {actionNotice}
        </Alert>
      )}

      {undoWarning && (
        <Alert
          tone="warning"
          role="status"
          testId="queue-undo-warning"
          action={
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setUndoWarning(null)}
            >
              知道了
            </button>
          }
        >
          {undoWarning}
        </Alert>
      )}

      {actionError && (
        <Alert
          tone="danger"
          role="alert"
          testId="queue-action-error"
          action={
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setActionError(null)}
            >
              关闭
            </button>
          }
        >
          {actionError}
        </Alert>
      )}

      {/* Split pane */}
      {loading ? (
        <p className="muted text-sm" data-testid="queue-loading">
          正在读取问题…
        </p>
      ) : effectiveItems.length === 0 ? (
        <div className="card">
          <EmptyState
            icon="bug"
            title={`没有${reviewStateLabel[state]}的问题`}
            description={
              state === 'needs_review'
                ? '当前待审核的问题已全部处理完毕，可切换上方标签查看其他状态的问题。'
                : '当前筛选分类下暂无问题，可切换上方标签查看其他状态的问题。'
            }
          />
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(280px, 360px) minmax(0, 1fr)',
            gap: 'var(--space-4)',
            alignItems: 'start',
          }}
          data-testid="queue-split-layout"
        >
          {/* Left Pane: Queue List */}
          <div
            className="card card-flush"
            style={{
              maxHeight: 'calc(100vh - 210px)',
              display: 'flex',
              flexDirection: 'column',
            }}
            data-testid="queue-left-pane"
          >
            <div
              style={{
                padding: '10px 14px',
                borderBottom: '1px solid var(--color-border-subtle)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 'var(--space-2)',
              }}
            >
              <span className="text-sm strong">
                {reviewStateLabel[state]}队列
              </span>
              <span className="muted text-xs mono">
                {selectedIndex + 1} / {effectiveItems.length}
              </span>
            </div>

            <div
              style={{
                overflowY: 'auto',
                padding: 'var(--space-2)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
              role="listbox"
              aria-label="问题审核队列列表"
              data-testid="queue-items-list"
            >
              {effectiveItems.map((row) => {
                const isSelected = row.finding.id === currentFinding?.id;
                return (
                  <button
                    key={row.finding.id}
                    ref={(el) => {
                      rowButtonRefs.current[row.finding.id] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`mo-card ${isSelected ? 'is-selected' : ''}`}
                    style={{
                      borderColor: isSelected
                        ? 'var(--color-text-main)'
                        : 'var(--color-border-subtle)',
                      background: isSelected
                        ? 'var(--color-primary-subtle)'
                        : 'var(--color-bg-surface)',
                      boxShadow: isSelected
                        ? '0 0 0 1px var(--color-text-main)'
                        : 'none',
                    }}
                    onClick={() => setSelectedId(row.finding.id)}
                    data-testid={`queue-item-${row.finding.id}`}
                  >
                    <div className="mo-card-head">
                      <AppIcon
                        name="bug"
                        size={15}
                        className={`mo-status-icon is-${row.finding.status === 'confirmed' ? 'danger' : 'warning'}`}
                      />
                      <span className="mo-card-title">{row.finding.title}</span>
                    </div>
                    <div className="mo-card-meta">
                      <span
                        className={`badge badge-sm ${severityBadgeTone(row.finding.severity)}`}
                      >
                        {severityLabel[row.finding.severity]}
                      </span>
                      <span>{findingStatusLabel[row.finding.status]}</span>
                      {row.occurrences > 1 && (
                        <span>出现 {row.occurrences} 次</span>
                      )}
                      {row.finding.recurrenceOf && (
                        <span className="mo-pill is-info">再次出现</span>
                      )}
                      {row.finding.externalIssue && (
                        <span
                          className={`mo-pill ${zentaoPillTone(row.finding.externalIssue.status)}`}
                        >
                          {zentaoBadgeText(row.finding.externalIssue)}
                        </span>
                      )}
                      <span style={{ marginLeft: 'auto' }}>
                        {relativeTime(row.lastSeenAt)}
                      </span>
                    </div>
                  </button>
                );
              })}

              {page.nextCursor && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm btn-block"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                  data-testid="btn-queue-load-more"
                >
                  {loadingMore ? '读取中…' : '加载更多'}
                </button>
              )}
            </div>
          </div>

          {/* Right Pane: Active Finding Detail */}
          {currentFinding && (
            <div
              className="stack"
              style={{ minWidth: 0 }}
              data-testid="queue-right-pane"
            >
              {/* Header & Triage Quick Actions */}
              <div className="card stack stack-sm">
                <div
                  className="row row-top spread"
                  style={{ gap: 'var(--space-3)', flexWrap: 'wrap' }}
                >
                  <div
                    className="stack stack-xs"
                    style={{ minWidth: 0, flex: 1 }}
                  >
                    <div className="row row-wrap" style={{ gap: 6 }}>
                      <span
                        className={`badge ${severityBadgeTone(currentFinding.severity)}`}
                        data-testid="queue-detail-severity"
                      >
                        严重程度：{severityLabel[currentFinding.severity]}
                      </span>
                      <StatusBadge status={currentFinding.status} />
                      <span
                        className="badge badge-info"
                        data-testid="queue-detail-disposition"
                      >
                        审查状态：
                        {triageLabel[currentFinding.triageDisposition]}
                      </span>
                      {link && (
                        <span className="badge badge-info">{link.label}</span>
                      )}
                      <code className="text-xs muted">{currentFinding.id}</code>
                    </div>
                    <h2
                      style={{
                        fontSize: 'var(--text-xl)',
                        marginTop: 4,
                        wordBreak: 'break-word',
                      }}
                      data-testid="queue-detail-title"
                    >
                      {currentFinding.title}
                    </h2>
                  </div>

                  <div className="btn-group">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={retesting}
                      onClick={() => void triggerRetest()}
                      data-testid="btn-queue-retest"
                    >
                      <AppIcon name="rotate-cw" size={13} />
                      {retesting ? '重测中…' : '重测 (R)'}
                    </button>
                    {!currentFinding.externalIssue && zentaoEnabled && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={zentaoDraftLoading}
                        onClick={() =>
                          void openZentaoModalForFinding(currentFinding)
                        }
                        data-testid="btn-queue-draft-zentao"
                      >
                        <AppIcon name="send" size={13} />
                        {zentaoDraftLoading ? '准备中…' : '提到禅道'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => openFullDetail(currentFinding)}
                      data-testid="btn-queue-open-detail"
                    >
                      查看完整详情
                      <AppIcon name="arrow-right" size={13} />
                    </button>
                  </div>
                </div>

                {/* Associated Zentao Info */}
                {currentFinding.externalIssue && (
                  <div
                    className="panel row row-wrap spread"
                    style={{ padding: '8px 12px', gap: 'var(--space-2)' }}
                    data-testid="queue-detail-zentao-info"
                  >
                    <div className="row row-wrap" style={{ gap: 8 }}>
                      <span className="text-sm strong">关联禅道：</span>
                      <a
                        href={currentFinding.externalIssue.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="badge badge-primary"
                        data-testid="queue-zentao-link"
                      >
                        禅道 Bug #{currentFinding.externalIssue.id}
                        {zentaoStatusLabel(currentFinding.externalIssue.status)
                          ? ` · ${zentaoStatusLabel(currentFinding.externalIssue.status)}`
                          : ''}
                        <AppIcon name="external-link" size={12} />
                      </a>
                    </div>
                    {currentFinding.externalIssue.syncedAt && (
                      <span className="muted text-xs">
                        最近同步{' '}
                        {relativeTime(currentFinding.externalIssue.syncedAt)}
                      </span>
                    )}
                  </div>
                )}

                {/* Quick Triage Buttons */}
                <div
                  style={{
                    paddingTop: 'var(--space-2)',
                    borderTop: '1px solid var(--color-border-subtle)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 'var(--space-2)',
                  }}
                >
                  <div className="btn-group">
                    {(
                      Object.entries(DISPOSITION_META) as Array<
                        [QueueDisposition, DispositionMeta]
                      >
                    ).map(([disp, meta]) => (
                      <button
                        key={disp}
                        type="button"
                        className={`btn ${meta.buttonClass} btn-sm`}
                        disabled={triageSubmitting || undoing}
                        onClick={() => openReasonBar(disp)}
                        data-testid={`btn-queue-triage-${disp}`}
                      >
                        {meta.label} ({meta.keyHint})
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Single-finding Retest Feedback Banner */}
              <FindingRetestNotice
                retestNoticeRun={retestNoticeRun}
                retestError={retestError}
              />

              {/* Expected / Actual */}
              <div className="grid-2 lqa-compare">
                <div className="lqa-compare-box is-expected">
                  <div className="lqa-compare-label">
                    <AppIcon name="check-circle" size={15} />
                    期望
                  </div>
                  <p>{currentFinding.expected}</p>
                </div>
                <div className="lqa-compare-box is-actual">
                  <div className="lqa-compare-label">
                    <AppIcon name="x-circle" size={15} />
                    实际
                  </div>
                  <p>{currentFinding.actual}</p>
                </div>
              </div>

              {/* Reproduction Steps */}
              <Section
                icon="list"
                title="复现步骤"
                testId="queue-repro-section"
              >
                {currentFinding.reproSteps.length === 0 ? (
                  <p className="muted text-sm">暂无复现步骤记录。</p>
                ) : (
                  <ol className="lqa-steps" data-testid="queue-repro-steps">
                    {currentFinding.reproSteps.map((step, idx) => (
                      <li key={idx}>
                        {step.replace(/^\s*\d+\s*[.、)）]\s*/, '')}
                      </li>
                    ))}
                  </ol>
                )}
              </Section>

              {/* Screenshot Evidence Thumbnails */}
              <Section
                icon="image"
                title={
                  <>
                    截图证据
                    <span className="badge badge-neutral badge-sm">
                      {visibleThumbs.length}
                    </span>
                  </>
                }
                testId="queue-evidence-section"
              >
                {loadingThumbs && visibleThumbs.length === 0 ? (
                  <p
                    className="muted text-sm"
                    data-testid="queue-evidence-loading"
                  >
                    正在读取截图证据…
                  </p>
                ) : visibleThumbs.length === 0 ? (
                  <p
                    className="muted text-sm"
                    data-testid="queue-evidence-empty"
                  >
                    当前问题暂无可预览的截图证据（完整证据文件可在详情页查看）。
                  </p>
                ) : (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns:
                        'repeat(auto-fill, minmax(160px, 1fr))',
                      gap: 'var(--space-3)',
                    }}
                    data-testid="queue-evidence-thumbs"
                  >
                    {visibleThumbs.map((thumb, index) => (
                      <button
                        key={thumb.artifactId}
                        type="button"
                        onClick={() => setEnlargedThumb(thumb)}
                        style={{
                          padding: 0,
                          border: '1px solid var(--color-border)',
                          borderRadius: 'var(--radius-md)',
                          overflow: 'hidden',
                          background: 'var(--color-bg-subtle)',
                          cursor: 'pointer',
                          textAlign: 'left',
                        }}
                        title="点击放大查看截图"
                        data-testid={`queue-evidence-thumb-${thumb.artifactId}`}
                      >
                        <img
                          src={thumb.url}
                          alt={`证据截图 ${index + 1}`}
                          style={{
                            display: 'block',
                            width: '100%',
                            height: 112,
                            objectFit: 'cover',
                          }}
                          onError={() =>
                            setBrokenThumbIds((prev) => ({
                              ...prev,
                              [thumb.artifactId]: true,
                            }))
                          }
                        />
                        <div
                          className="muted text-xs truncate mono"
                          style={{ padding: '4px 8px' }}
                        >
                          截图 {index + 1} · {thumb.artifactId}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </Section>

              {/* Retest Records */}
              <FindingRetestsSection
                findingId={currentFinding.id}
                items={retests}
                loading={loadingRetests}
                error={retestsError}
                onRefresh={() => void refreshRetests()}
                compact
              />

              {/* Bottom Single-Line Reason Input Bar */}
              {pendingDisposition && (
                <form
                  onSubmit={(e) => void handleCommitReason(e)}
                  className="card"
                  style={{
                    position: 'sticky',
                    bottom: 'var(--space-3)',
                    zIndex: 10,
                    boxShadow: 'var(--shadow-lg)',
                    borderColor: 'var(--color-text-main)',
                  }}
                  data-testid="queue-reason-bar"
                >
                  {pendingDisposition === 'duplicate' && (
                    <div className="stack stack-xs" style={{ marginBottom: 8 }}>
                      <Alert
                        tone="warning"
                        role="status"
                        testId="queue-duplicate-hide-hint"
                      >
                        标为重复后，这条问题会从各个列表中隐藏。
                      </Alert>
                      <div
                        className="row row-wrap"
                        style={{ gap: 'var(--space-2)' }}
                        data-testid="queue-duplicate-target-picker"
                      >
                        <label
                          htmlFor="queue-duplicate-target-select"
                          className="muted text-xs"
                        >
                          重复说明（可选，写入理由）：
                        </label>
                        {duplicateCandidates.length > 0 ? (
                          <select
                            id="queue-duplicate-target-select"
                            className="form-select"
                            style={{ flex: '1 1 260px', minWidth: 200 }}
                            value={duplicateTargetId}
                            onChange={(e) =>
                              handleSelectDuplicateTarget(e.target.value)
                            }
                            onKeyDown={(e) => {
                              if (
                                e.key === 'Escape' &&
                                !e.nativeEvent.isComposing
                              ) {
                                e.preventDefault();
                                e.stopPropagation();
                                cancelReasonBar();
                              }
                            }}
                            disabled={triageSubmitting}
                            aria-label="重复说明（可选，写入理由）"
                            data-testid="queue-duplicate-target-select"
                          >
                            <option value="">
                              选择同项目问题以自动填入重复理由（仅写入理由文本）…
                            </option>
                            {duplicateCandidates.map((cand) => (
                              <option key={cand.id} value={cand.id}>
                                {cand.title} (#{cand.id}) ·{' '}
                                {triageLabel[cand.triageDisposition]}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span
                            className="muted text-xs"
                            data-testid="queue-duplicate-no-candidates"
                          >
                            当前列表暂无其他问题可选，请直接输入重复说明（写入理由）后提交
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                  <div
                    className="row row-wrap"
                    style={{ gap: 'var(--space-2)' }}
                  >
                    <span className="badge badge-primary">
                      判定：{DISPOSITION_META[pendingDisposition].label}
                    </span>
                    <input
                      ref={reasonInputRef}
                      type="text"
                      className="form-input"
                      style={{ flex: '1 1 240px', minWidth: 180 }}
                      value={reasonText}
                      onChange={(e) => {
                        setReasonText(e.target.value);
                        if (reasonError) setReasonError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelReasonBar();
                        }
                      }}
                      disabled={triageSubmitting}
                      placeholder="输入判定理由，按 Enter 提交，按 Esc 取消"
                      aria-label="判定理由"
                      data-testid="queue-reason-input"
                    />
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={triageSubmitting}
                      data-testid="btn-queue-reason-submit"
                    >
                      {triageSubmitting ? '提交中…' : '提交 (Enter)'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={triageSubmitting}
                      onClick={cancelReasonBar}
                      data-testid="btn-queue-reason-cancel"
                    >
                      取消 (Esc)
                    </button>
                  </div>
                  {pendingDisposition === 'works_as_intended' && (
                    <p className="muted text-xs" style={{ marginTop: 6 }}>
                      提交后将自动生成一条待批准的项目知识草稿。
                    </p>
                  )}
                  {reasonError && (
                    <p
                      className="field-error"
                      role="alert"
                      style={{ marginTop: 6 }}
                      data-testid="queue-reason-error"
                    >
                      {reasonError}
                    </p>
                  )}
                </form>
              )}
            </div>
          )}
        </div>
      )}

      {/* Shortcuts Help Modal */}
      {helpOpen && (
        <Modal
          title="审核队列快捷键说明"
          description="输入框获得焦点或弹窗打开时快捷键自动暂停，避免误触。"
          onClose={() => setHelpOpen(false)}
          testId="queue-shortcuts-modal"
          overlayTestId="queue-shortcuts-modal-overlay"
          footer={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setHelpOpen(false)}
              data-testid="btn-close-shortcuts-modal"
            >
              知道了
            </button>
          }
        >
          <dl className="kv" data-testid="queue-shortcuts-list">
            {SHORTCUT_ITEMS.map((item) => (
              <React.Fragment key={item.keys}>
                <dt>
                  <code>{item.keys}</code>
                </dt>
                <dd>{item.description}</dd>
              </React.Fragment>
            ))}
          </dl>
        </Modal>
      )}

      {/* Enlarged Evidence Screenshot Preview Modal */}
      {enlargedThumb && (
        <Modal
          title="证据截图预览"
          description={enlargedThumb.artifactId}
          size="lg"
          onClose={() => setEnlargedThumb(null)}
          testId="queue-evidence-preview-modal"
        >
          <img
            src={enlargedThumb.url}
            alt="证据截图大图预览"
            style={{
              display: 'block',
              maxWidth: '100%',
              maxHeight: '72vh',
              margin: '0 auto',
              borderRadius: 'var(--radius-md)',
            }}
          />
        </Modal>
      )}

      {/* Zentao Bug Modal */}
      {zentaoPreview && zentaoModalTargetId && (
        <ZentaoBugModal
          findingId={zentaoModalTargetId}
          preview={zentaoPreview}
          onClose={() => {
            setZentaoPreview(null);
            setZentaoModalTargetId(null);
          }}
          onSubmitted={(updated) => void handleZentaoSubmitted(updated)}
        />
      )}
    </div>
  );
};
