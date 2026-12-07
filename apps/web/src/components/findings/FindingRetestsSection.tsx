import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FindingRetestRecord,
  ModelProfile,
  Run,
} from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { useApp } from '../../state/AppContext.tsx';
import { Section } from '../ui/Section.tsx';
import { Alert } from '../ui/Alert.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';
import { ProjectModelPicker } from '../models/ProjectModelPicker.tsx';
import {
  clearRunStartupNotice,
  formatRunWaitingListText,
  isRunWaitingEligibleStatus,
  recordRunStartupNotice,
  resolveActiveRunStartupNotice,
  resolveCreatedRunStartupNotice,
} from '../sessions/runWaiting.ts';

export const FINDING_RETEST_OUTCOME_LABELS: Record<
  FindingRetestRecord['outcome'],
  string
> = {
  fixed: '已修复（没再复现）',
  recurred: '仍能复现',
  inconclusive: '没有结论',
  pending: '复测中',
  not_run: '没复测',
};

export const RETEST_POLL_INTERVAL_MS = 10_000;
export const RETEST_POLL_MAX_INTERVAL_MS = 60_000;
export const RETEST_MAX_GET_RUN_FAILURES = 3;

const TERMINAL_RUN_STATUSES = new Set(['completed', 'cancelled', 'failed']);

export function isTerminalRunStatus(
  status: string | null | undefined,
): boolean {
  return Boolean(status && TERMINAL_RUN_STATUSES.has(status));
}

export function computeRetestPollDelayMs(
  baseIntervalMs: number,
  consecutiveErrors: number,
): number {
  if (consecutiveErrors <= 0) return baseIntervalMs;
  const maxDelay = Math.max(baseIntervalMs, RETEST_POLL_MAX_INTERVAL_MS);
  const backedOff = baseIntervalMs * 2 ** Math.min(consecutiveErrors, 30);
  return Math.min(maxDelay, backedOff);
}

function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.hidden === true) return true;
  if (
    typeof document.visibilityState === 'string' &&
    document.visibilityState !== 'visible'
  ) {
    return true;
  }
  return false;
}

function outcomeBadgeClass(outcome: FindingRetestRecord['outcome']): string {
  switch (outcome) {
    case 'fixed':
      return 'badge-success';
    case 'recurred':
      return 'badge-danger';
    case 'pending':
      return 'badge-info';
    case 'inconclusive':
      return 'badge-warning';
    case 'not_run':
    default:
      return 'badge-neutral';
  }
}

function formatRetestTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function sortRetestsNewestFirst(
  items: readonly FindingRetestRecord[],
): FindingRetestRecord[] {
  return items
    .map((item, idx) => ({ item, idx, ms: Date.parse(item.createdAt) }))
    .sort((a, b) => {
      if (Number.isFinite(a.ms) && Number.isFinite(b.ms) && b.ms !== a.ms) {
        return b.ms - a.ms;
      }
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export interface UseFindingRetestOptions {
  pollIntervalMs?: number;
  onRetestSettled?: (
    settled: FindingRetestRecord[],
    allRetests: FindingRetestRecord[],
  ) => void;
}

export interface UseFindingRetestResult {
  retesting: boolean;
  retestNoticeRun: Run | null;
  retestError: string | null;
  retests: FindingRetestRecord[];
  loadingRetests: boolean;
  retestsError: string | null;
  triggerRetest: (modelProfileId?: string) => Promise<Run | null>;
  refreshRetests: () => Promise<void>;
  clearRetestFeedback: () => void;
}

export function useFindingRetest(
  findingId: string | null,
  options?: UseFindingRetestOptions,
): UseFindingRetestResult {
  const pollIntervalMs = options?.pollIntervalMs ?? RETEST_POLL_INTERVAL_MS;
  const [retesting, setRetesting] = useState(false);
  const [retestNoticeRun, setRetestNoticeRun] = useState<Run | null>(null);
  const [retestError, setRetestError] = useState<string | null>(null);
  const [retests, setRetests] = useState<FindingRetestRecord[]>([]);
  const [loadingRetests, setLoadingRetests] = useState(false);
  const [retestsError, setRetestsError] = useState<string | null>(null);
  const [, setPollStopRevision] = useState(0);

  const mountedRef = useRef(true);
  const activeFindingIdRef = useRef<string | null>(findingId);
  activeFindingIdRef.current = findingId;
  const retestingRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const silentPollInFlightRef = useRef(false);
  const retestNoticeRunRef = useRef<Run | null>(null);
  const retestsRef = useRef<FindingRetestRecord[]>([]);
  retestsRef.current = retests;
  const activeRunIdsRef = useRef<Set<string>>(new Set());
  const pollableRunIdsRef = useRef<Set<string>>(new Set());
  const finalizedRunIdsRef = useRef<Set<string>>(new Set());
  const getRunFailuresByRunIdRef = useRef<Map<string, number>>(new Map());
  const getRunExhaustedRunIdsRef = useRef<Set<string>>(new Set());
  const consecutiveErrorsRef = useRef(0);
  const onRetestSettledRef = useRef(options?.onRetestSettled);
  onRetestSettledRef.current = options?.onRetestSettled;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
      inFlightRef.current = false;
      silentPollInFlightRef.current = false;
      retestingRef.current = false;
    };
  }, []);

  const loadRetests = useCallback(
    async (
      targetId: string,
      loadOpts?: { silent?: boolean },
    ): Promise<boolean> => {
      const silent = Boolean(loadOpts?.silent);
      const seq = ++fetchSeqRef.current;
      inFlightRef.current = true;
      if (!silent) {
        setLoadingRetests(true);
        setRetestsError(null);
      }
      try {
        const page = await defaultApiClient.listFindingRetests(targetId);
        if (
          !mountedRef.current ||
          activeFindingIdRef.current !== targetId ||
          seq !== fetchSeqRef.current
        ) {
          return false;
        }
        consecutiveErrorsRef.current = 0;
        let sorted = sortRetestsNewestFirst(page.items);

        let newlyExhausted = false;
        const noticeRun = retestNoticeRunRef.current;
        if (noticeRun && !isTerminalRunStatus(noticeRun.status)) {
          const matched = sorted.find((item) => item.runId === noticeRun.id);
          const matchedTerminated = Boolean(
            matched && isTerminalRunStatus(matched.runStatus),
          );
          if (matched) {
            getRunFailuresByRunIdRef.current.delete(noticeRun.id);
          }
          const needsRunSync =
            !matched ||
            matchedTerminated ||
            Boolean(
              matched.runStatus && matched.runStatus !== noticeRun.status,
            ) ||
            Boolean(matched.runTitle && matched.runTitle !== noticeRun.title);
          if (needsRunSync) {
            const canCallGetRun =
              typeof defaultApiClient.getRun === 'function' &&
              !getRunExhaustedRunIdsRef.current.has(noticeRun.id);
            let fetchedRun: Run | null = null;
            let getRunFailed = false;
            if (canCallGetRun) {
              try {
                fetchedRun = await defaultApiClient.getRun(noticeRun.id);
                if (!fetchedRun) {
                  getRunFailed = true;
                }
              } catch {
                fetchedRun = null;
                getRunFailed = true;
              }
            }
            if (
              !mountedRef.current ||
              activeFindingIdRef.current !== targetId ||
              seq !== fetchSeqRef.current
            ) {
              return false;
            }
            if (canCallGetRun) {
              if (fetchedRun) {
                getRunFailuresByRunIdRef.current.set(noticeRun.id, 0);
                getRunExhaustedRunIdsRef.current.delete(noticeRun.id);
              } else if (getRunFailed && !matched) {
                const nextFailures =
                  (getRunFailuresByRunIdRef.current.get(noticeRun.id) ?? 0) + 1;
                getRunFailuresByRunIdRef.current.set(
                  noticeRun.id,
                  nextFailures,
                );
                if (nextFailures >= RETEST_MAX_GET_RUN_FAILURES) {
                  getRunExhaustedRunIdsRef.current.add(noticeRun.id);
                  newlyExhausted = true;
                }
              }
            }
            if (retestNoticeRunRef.current?.id === noticeRun.id) {
              if (fetchedRun) {
                retestNoticeRunRef.current = fetchedRun;
                setRetestNoticeRun(fetchedRun);
                if (
                  !isRunWaitingEligibleStatus(fetchedRun.status) ||
                  (fetchedRun.waiting === null &&
                    fetchedRun.phase !== 'preflight' &&
                    !fetchedRun.startupNotice)
                ) {
                  clearRunStartupNotice(fetchedRun.id);
                }
              } else if (matched) {
                const derivedStatus: Run['status'] =
                  (matched.runStatus as Run['status']) || noticeRun.status;
                const nextTitle = matched.runTitle || noticeRun.title;
                if (
                  derivedStatus !== noticeRun.status ||
                  nextTitle !== noticeRun.title
                ) {
                  const patchedRun: Run = {
                    ...noticeRun,
                    status: derivedStatus,
                    ...(nextTitle !== undefined ? { title: nextTitle } : {}),
                  };
                  retestNoticeRunRef.current = patchedRun;
                  setRetestNoticeRun(patchedRun);
                }
              }
            }
          }
        }

        const latestNoticeRun = retestNoticeRunRef.current;
        const justTerminatedIds: string[] = [];

        for (const item of sorted) {
          const noticeTerminated = Boolean(
            latestNoticeRun &&
            latestNoticeRun.id === item.runId &&
            isTerminalRunStatus(latestNoticeRun.status),
          );
          const itemTerminated =
            isTerminalRunStatus(item.runStatus) || noticeTerminated;

          if (!itemTerminated) {
            if (item.runStatus && !finalizedRunIdsRef.current.has(item.runId)) {
              activeRunIdsRef.current.add(item.runId);
            }
          } else if (activeRunIdsRef.current.has(item.runId)) {
            activeRunIdsRef.current.delete(item.runId);
            finalizedRunIdsRef.current.add(item.runId);
            justTerminatedIds.push(item.runId);
          }
        }

        if (
          latestNoticeRun &&
          !finalizedRunIdsRef.current.has(latestNoticeRun.id) &&
          !sorted.some((item) => item.runId === latestNoticeRun.id)
        ) {
          if (!isTerminalRunStatus(latestNoticeRun.status)) {
            activeRunIdsRef.current.add(latestNoticeRun.id);
          } else if (activeRunIdsRef.current.has(latestNoticeRun.id)) {
            activeRunIdsRef.current.delete(latestNoticeRun.id);
            finalizedRunIdsRef.current.add(latestNoticeRun.id);
            justTerminatedIds.push(latestNoticeRun.id);
          }
        }

        // Perform one final settle pull when previously non-terminal retest
        // session(s) enter a terminal status, ensuring final persisted outcomes
        // are captured before stopping polling.
        if (justTerminatedIds.length > 0) {
          const settlePage = await defaultApiClient
            .listFindingRetests(targetId)
            .catch(() => null);
          if (
            !mountedRef.current ||
            activeFindingIdRef.current !== targetId ||
            seq !== fetchSeqRef.current
          ) {
            return false;
          }
          if (settlePage) {
            sorted = sortRetestsNewestFirst(settlePage.items);
            for (const item of sorted) {
              const noticeTerminated = Boolean(
                retestNoticeRunRef.current &&
                retestNoticeRunRef.current.id === item.runId &&
                isTerminalRunStatus(retestNoticeRunRef.current.status),
              );
              const itemTerminated =
                isTerminalRunStatus(item.runStatus) || noticeTerminated;
              if (!itemTerminated) {
                if (
                  item.runStatus &&
                  !finalizedRunIdsRef.current.has(item.runId)
                ) {
                  activeRunIdsRef.current.add(item.runId);
                }
              } else if (activeRunIdsRef.current.has(item.runId)) {
                activeRunIdsRef.current.delete(item.runId);
                finalizedRunIdsRef.current.add(item.runId);
                justTerminatedIds.push(item.runId);
              }
            }
          }

          const currentNotice = retestNoticeRunRef.current;
          if (currentNotice) {
            if (!isTerminalRunStatus(currentNotice.status)) {
              const matchedFinal = sorted.find(
                (item) => item.runId === currentNotice.id,
              );
              if (matchedFinal && isTerminalRunStatus(matchedFinal.runStatus)) {
                const patchedRun: Run = {
                  ...currentNotice,
                  status: matchedFinal.runStatus as Run['status'],
                  ...(matchedFinal.runTitle
                    ? { title: matchedFinal.runTitle }
                    : {}),
                };
                retestNoticeRunRef.current = patchedRun;
                setRetestNoticeRun(patchedRun);
              }
            } else {
              sorted = sorted.map((item) =>
                item.runId === currentNotice.id &&
                !isTerminalRunStatus(item.runStatus)
                  ? { ...item, runStatus: currentNotice.status }
                  : item,
              );
            }
          }
        }

        const nextPollableRunIds = new Set<string>();

        for (const item of sorted) {
          const currentNotice = retestNoticeRunRef.current;
          const noticeTerminated = Boolean(
            currentNotice &&
            currentNotice.id === item.runId &&
            isTerminalRunStatus(currentNotice.status),
          );
          const itemTerminated =
            isTerminalRunStatus(item.runStatus) || noticeTerminated;
          if (itemTerminated) {
            getRunFailuresByRunIdRef.current.delete(item.runId);
            getRunExhaustedRunIdsRef.current.delete(item.runId);
            continue;
          }
          if (item.runStatus && !finalizedRunIdsRef.current.has(item.runId)) {
            nextPollableRunIds.add(item.runId);
          }
        }

        const finalNotice = retestNoticeRunRef.current;
        if (finalNotice) {
          if (isTerminalRunStatus(finalNotice.status)) {
            getRunFailuresByRunIdRef.current.delete(finalNotice.id);
            getRunExhaustedRunIdsRef.current.delete(finalNotice.id);
          } else if (
            !finalizedRunIdsRef.current.has(finalNotice.id) &&
            !getRunExhaustedRunIdsRef.current.has(finalNotice.id) &&
            !sorted.some(
              (item) =>
                item.runId === finalNotice.id &&
                isTerminalRunStatus(item.runStatus),
            )
          ) {
            nextPollableRunIds.add(finalNotice.id);
          }
        }

        pollableRunIdsRef.current = nextPollableRunIds;
        if (newlyExhausted) {
          setPollStopRevision((rev) => rev + 1);
        }

        retestsRef.current = sorted;
        setRetests(sorted);
        setRetestsError(null);

        if (justTerminatedIds.length > 0) {
          const terminatedSet = new Set(justTerminatedIds);
          const settledItems = sorted.filter((item) =>
            terminatedSet.has(item.runId),
          );
          if (settledItems.length > 0) {
            onRetestSettledRef.current?.(settledItems, sorted);
          }
        }
        return true;
      } catch (err) {
        if (
          mountedRef.current &&
          activeFindingIdRef.current === targetId &&
          seq === fetchSeqRef.current
        ) {
          if (silent) {
            consecutiveErrorsRef.current += 1;
          } else {
            setRetestsError(
              err instanceof Error && err.message
                ? err.message
                : '读取复测记录失败，请稍后重试',
            );
          }
        }
        return false;
      } finally {
        if (
          activeFindingIdRef.current === targetId &&
          seq === fetchSeqRef.current
        ) {
          inFlightRef.current = false;
          if (mountedRef.current) {
            setLoadingRetests(false);
          }
        }
      }
    },
    [],
  );

  useEffect(() => {
    fetchSeqRef.current += 1;
    inFlightRef.current = false;
    silentPollInFlightRef.current = false;
    retestingRef.current = false;
    retestNoticeRunRef.current = null;
    retestsRef.current = [];
    activeRunIdsRef.current = new Set();
    pollableRunIdsRef.current = new Set();
    finalizedRunIdsRef.current = new Set();
    getRunFailuresByRunIdRef.current = new Map();
    getRunExhaustedRunIdsRef.current = new Set();
    consecutiveErrorsRef.current = 0;
    setRetesting(false);
    setRetestNoticeRun(null);
    setRetestError(null);
    setRetests([]);
    setRetestsError(null);

    if (!findingId) {
      setLoadingRetests(false);
      return;
    }

    void loadRetests(findingId, { silent: false });
  }, [findingId, loadRetests]);

  const hasActiveRetestInList = retests.some(
    (item) =>
      Boolean(item.runStatus) &&
      !isTerminalRunStatus(item.runStatus) &&
      !finalizedRunIdsRef.current.has(item.runId),
  );
  const hasActiveNoticeRun = Boolean(
    retestNoticeRun &&
    !isTerminalRunStatus(retestNoticeRun.status) &&
    !finalizedRunIdsRef.current.has(retestNoticeRun.id) &&
    !getRunExhaustedRunIdsRef.current.has(retestNoticeRun.id) &&
    !retests.some(
      (item) =>
        item.runId === retestNoticeRun.id &&
        isTerminalRunStatus(item.runStatus),
    ),
  );
  const shouldPollRetests = Boolean(
    findingId &&
    pollIntervalMs > 0 &&
    (hasActiveRetestInList || hasActiveNoticeRun),
  );

  useEffect(() => {
    if (!findingId || !shouldPollRetests) return;

    let disposed = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const setTimer =
      typeof window !== 'undefined' && typeof window.setTimeout === 'function'
        ? window.setTimeout.bind(window)
        : setTimeout;
    const clearTimer =
      typeof window !== 'undefined' && typeof window.clearTimeout === 'function'
        ? window.clearTimeout.bind(window)
        : clearTimeout;

    const cancelScheduledTimer = () => {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
    };

    const scheduleNext = () => {
      cancelScheduledTimer();
      if (
        disposed ||
        !mountedRef.current ||
        activeFindingIdRef.current !== findingId ||
        pollableRunIdsRef.current.size === 0 ||
        isDocumentHidden()
      ) {
        return;
      }
      const delay = computeRetestPollDelayMs(
        pollIntervalMs,
        consecutiveErrorsRef.current,
      );
      timerId = setTimer(() => {
        timerId = null;
        void runSilentPoll();
      }, delay);
    };

    const runSilentPoll = async () => {
      if (
        disposed ||
        !mountedRef.current ||
        activeFindingIdRef.current !== findingId
      ) {
        return;
      }
      if (pollableRunIdsRef.current.size === 0 || isDocumentHidden()) {
        cancelScheduledTimer();
        return;
      }
      if (inFlightRef.current) {
        if (!silentPollInFlightRef.current && timerId === null) {
          scheduleNext();
        }
        return;
      }
      cancelScheduledTimer();
      silentPollInFlightRef.current = true;
      try {
        await loadRetests(findingId, { silent: true });
      } finally {
        if (activeFindingIdRef.current === findingId) {
          silentPollInFlightRef.current = false;
        }
      }
      if (
        !disposed &&
        mountedRef.current &&
        activeFindingIdRef.current === findingId &&
        pollableRunIdsRef.current.size > 0 &&
        !isDocumentHidden()
      ) {
        scheduleNext();
      }
    };

    if (!isDocumentHidden()) {
      scheduleNext();
    }

    const handleVisibilityChange = () => {
      if (isDocumentHidden()) {
        cancelScheduledTimer();
        return;
      }
      if (pollableRunIdsRef.current.size > 0) {
        void runSilentPoll();
      }
    };

    const handleWindowFocus = () => {
      if (isDocumentHidden()) return;
      if (pollableRunIdsRef.current.size > 0) {
        void runSilentPoll();
      }
    };

    if (
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function'
    ) {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      window.addEventListener('focus', handleWindowFocus);
    }

    return () => {
      disposed = true;
      cancelScheduledTimer();
      if (
        typeof document !== 'undefined' &&
        typeof document.removeEventListener === 'function'
      ) {
        document.removeEventListener(
          'visibilitychange',
          handleVisibilityChange,
        );
      }
      if (
        typeof window !== 'undefined' &&
        typeof window.removeEventListener === 'function'
      ) {
        window.removeEventListener('focus', handleWindowFocus);
      }
    };
  }, [findingId, shouldPollRetests, pollIntervalMs, loadRetests]);

  const refreshRetests = useCallback(async () => {
    if (!activeFindingIdRef.current) return;
    await loadRetests(activeFindingIdRef.current, { silent: false });
  }, [loadRetests]);

  const triggerRetest = useCallback(
    async (modelProfileId?: string): Promise<Run | null> => {
      const targetId = activeFindingIdRef.current;
      if (!targetId || retestingRef.current) return null;

      retestingRef.current = true;
      retestNoticeRunRef.current = null;
      setRetesting(true);
      setRetestError(null);
      setRetestNoticeRun(null);

      try {
        const newRun = await defaultApiClient.retestFinding(
          targetId,
          modelProfileId,
        );
        recordRunStartupNotice(newRun);
        if (mountedRef.current && activeFindingIdRef.current === targetId) {
          retestNoticeRunRef.current = newRun;
          getRunFailuresByRunIdRef.current.delete(newRun.id);
          getRunExhaustedRunIdsRef.current.delete(newRun.id);
          finalizedRunIdsRef.current.delete(newRun.id);
          if (!isTerminalRunStatus(newRun.status)) {
            activeRunIdsRef.current.add(newRun.id);
            pollableRunIdsRef.current.add(newRun.id);
          }
          setRetestNoticeRun(newRun);
          await loadRetests(targetId, { silent: true });
        }
        return newRun;
      } catch (err) {
        if (mountedRef.current && activeFindingIdRef.current === targetId) {
          setRetestError(
            err instanceof Error && err.message
              ? err.message
              : '发起复测失败，请稍后重试',
          );
        }
        return null;
      } finally {
        retestingRef.current = false;
        if (mountedRef.current && activeFindingIdRef.current === targetId) {
          setRetesting(false);
        }
      }
    },
    [loadRetests],
  );

  const clearRetestFeedback = useCallback(() => {
    const prevNoticeId = retestNoticeRunRef.current?.id;
    retestNoticeRunRef.current = null;
    if (
      prevNoticeId &&
      !retestsRef.current.some(
        (item) =>
          item.runId === prevNoticeId &&
          Boolean(item.runStatus) &&
          !isTerminalRunStatus(item.runStatus) &&
          !finalizedRunIdsRef.current.has(item.runId),
      )
    ) {
      pollableRunIdsRef.current.delete(prevNoticeId);
    }
    setRetestNoticeRun(null);
    setRetestError(null);
  }, []);

  return {
    retesting,
    retestNoticeRun,
    retestError,
    retests,
    loadingRetests,
    retestsError,
    triggerRetest,
    refreshRetests,
    clearRetestFeedback,
  };
}

export interface FindingRetestNoticeProps {
  retestNoticeRun: Run | null;
  retestError: string | null;
  retests?: FindingRetestRecord[];
}

export const FindingRetestNotice: React.FC<FindingRetestNoticeProps> = ({
  retestNoticeRun,
  retestError,
  retests,
}) => {
  const { setRoute } = useApp();

  if (!retestNoticeRun && !retestError) return null;

  const matchedRetest =
    retestNoticeRun && retests
      ? (retests.find((item) => item.runId === retestNoticeRun.id) ?? null)
      : null;
  const effectiveRunStatus =
    matchedRetest?.runStatus && isTerminalRunStatus(matchedRetest.runStatus)
      ? matchedRetest.runStatus
      : retestNoticeRun?.status;
  const isSettled = isTerminalRunStatus(effectiveRunStatus);
  const settledOutcome =
    isSettled && matchedRetest && matchedRetest.outcome !== 'pending'
      ? matchedRetest.outcome
      : null;
  const sessionTitle = retestNoticeRun
    ? retestNoticeRun.title || matchedRetest?.runTitle || retestNoticeRun.id
    : '';

  const resolveNoticeTone = ():
    'info' | 'success' | 'warning' | 'danger' | 'neutral' => {
    if (!retestNoticeRun || !isSettled) return 'success';
    if (settledOutcome === 'fixed') return 'success';
    if (settledOutcome === 'recurred' || settledOutcome === 'inconclusive') {
      return 'warning';
    }
    if (effectiveRunStatus === 'failed') return 'danger';
    if (effectiveRunStatus === 'cancelled' || settledOutcome === 'not_run') {
      return 'neutral';
    }
    return 'success';
  };

  const renderNoticeMessage = () => {
    if (!retestNoticeRun) return null;
    if (!isSettled) {
      return (
        <>
          已开始复测（新会话：
          <code>{sessionTitle}</code>）
        </>
      );
    }
    if (
      effectiveRunStatus === 'cancelled' &&
      (!settledOutcome || settledOutcome === 'not_run')
    ) {
      return (
        <>
          复测已取消（会话：
          <code>{sessionTitle}</code>）
        </>
      );
    }
    if (
      effectiveRunStatus === 'failed' &&
      (!settledOutcome || settledOutcome === 'not_run')
    ) {
      return (
        <>
          复测会话执行失败（会话：
          <code>{sessionTitle}</code>）
        </>
      );
    }
    if (settledOutcome) {
      const outcomeLabel =
        FINDING_RETEST_OUTCOME_LABELS[settledOutcome] ?? settledOutcome;
      return (
        <>
          复测已完成：{outcomeLabel}（会话：
          <code>{sessionTitle}</code>）
        </>
      );
    }
    return (
      <>
        复测已完成（会话：
        <code>{sessionTitle}</code>）
      </>
    );
  };

  const retestStartupNotice =
    !isSettled && retestNoticeRun
      ? (resolveActiveRunStartupNotice(retestNoticeRun.id, retestNoticeRun) ??
        resolveCreatedRunStartupNotice(retestNoticeRun))
      : null;
  const retestWaitingText =
    !isSettled && retestNoticeRun
      ? formatRunWaitingListText(retestNoticeRun)
      : null;

  return (
    <>
      {retestNoticeRun && (
        <Alert
          tone={resolveNoticeTone()}
          role="status"
          testId="finding-retest-notice"
          action={
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                setRoute('workbench', { runId: retestNoticeRun.id })
              }
              data-testid="btn-open-retest-session"
            >
              {isSettled ? '查看复测会话' : '前往新会话'}
              <AppIcon name="arrow-right" size={12} />
            </button>
          }
        >
          {renderNoticeMessage()}
          {retestWaitingText && !retestStartupNotice && (
            <div
              className="text-xs muted"
              data-testid="finding-retest-waiting-note"
            >
              {retestWaitingText}
            </div>
          )}
        </Alert>
      )}
      {retestStartupNotice && (
        <Alert
          tone="warning"
          role="status"
          testId="finding-retest-startup-notice"
        >
          <strong>{retestStartupNotice}</strong>
          {retestWaitingText && (
            <div className="text-xs">{retestWaitingText}</div>
          )}
        </Alert>
      )}
      {retestError && (
        <Alert tone="danger" role="alert" testId="finding-retest-error">
          {retestError}
        </Alert>
      )}
    </>
  );
};

interface FindingRetestModelControlsProps {
  sourceRunId: string;
  onRetest: (modelProfileId: string) => Promise<Run | null>;
  retesting: boolean;
}

const FindingRetestModelControls: React.FC<FindingRetestModelControlsProps> = ({
  sourceRunId,
  onRetest,
  retesting,
}) => {
  const [projectModels, setProjectModels] = useState<ModelProfile[]>([]);
  const [selectedModelProfileId, setSelectedModelProfileId] = useState('');
  const [modelOptionsLoading, setModelOptionsLoading] = useState(true);
  const [modelOptionsError, setModelOptionsError] = useState<string | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    async function loadModels() {
      try {
        const sourceRun = await defaultApiClient.getRun(sourceRunId);
        if (cancelled) return;
        if (sourceRun?.id !== sourceRunId || !sourceRun.projectId) {
          throw new Error('无法确定原会话所属项目');
        }
        const page = await defaultApiClient.listProjectModels(
          sourceRun.projectId,
          { limit: 100 },
        );
        if (!cancelled) {
          setProjectModels(
            page.items.filter((model) => model.status !== 'disabled'),
          );
        }
      } catch (error) {
        if (!cancelled) {
          setModelOptionsError(
            error instanceof Error ? error.message : '读取项目授权模型失败',
          );
        }
      } finally {
        if (!cancelled) setModelOptionsLoading(false);
      }
    }
    void loadModels();
    return () => {
      cancelled = true;
    };
  }, [sourceRunId]);

  const canRetestWithModel =
    !retesting &&
    !modelOptionsLoading &&
    projectModels.some((model) => model.id === selectedModelProfileId);

  const handleRetestWithSelectedModel = () => {
    if (!canRetestWithModel) return;
    void onRetest(selectedModelProfileId);
  };

  return (
    <div className="stack stack-xs" data-testid="finding-retest-model-controls">
      <div className="row row-wrap">
        <ProjectModelPicker
          models={projectModels}
          value={selectedModelProfileId}
          onChange={setSelectedModelProfileId}
          defaultOptionLabel="沿用原会话模型"
          label="复测模型"
          ariaLabel="复测模型"
          testId="select-retest-model-profile"
          disabled={modelOptionsLoading || retesting}
        />
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!canRetestWithModel}
          onClick={handleRetestWithSelectedModel}
          data-testid="btn-retest-with-model"
        >
          {retesting ? '重测中…' : '换个模型复测'}
        </button>
      </div>
      {modelOptionsError && (
        <Alert tone="warning" testId="retest-model-options-error">
          无法读取项目授权模型：{modelOptionsError}
          。仍可使用上方「重测」沿用原会话模型。
        </Alert>
      )}
    </div>
  );
};

export interface FindingRetestsSectionProps {
  findingId: string;
  sourceRunId?: string;
  items?: FindingRetestRecord[];
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
  onRetest?: (modelProfileId?: string) => Promise<Run | null>;
  retesting?: boolean;
  compact?: boolean;
}

export const FindingRetestsSection: React.FC<FindingRetestsSectionProps> = ({
  findingId,
  sourceRunId,
  items: externalItems,
  loading: externalLoading,
  error: externalError,
  onRefresh,
  onRetest,
  retesting = false,
  compact = false,
}) => {
  const { setRoute } = useApp();
  const internal = useFindingRetest(
    externalItems === undefined ? findingId : null,
  );

  const items =
    externalItems !== undefined
      ? sortRetestsNewestFirst(externalItems)
      : internal.retests;
  const loading =
    externalLoading !== undefined ? externalLoading : internal.loadingRetests;
  const error =
    externalError !== undefined ? externalError : internal.retestsError;
  const handleRefresh = onRefresh ?? (() => void internal.refreshRetests());

  return (
    <Section
      icon="history"
      title={
        <>
          复测记录
          <span className="badge badge-neutral badge-sm">{items.length}</span>
        </>
      }
      description={
        compact
          ? undefined
          : '使用原会话的环境与登录配置单独复测该问题的历史记录（最新在前）。'
      }
      actions={
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={handleRefresh}
          disabled={loading}
          data-testid="btn-refresh-retests"
        >
          <AppIcon name="refresh" size={13} />
          刷新
        </button>
      }
      testId="finding-retests-section"
    >
      {onRetest && sourceRunId && (
        <FindingRetestModelControls
          key={`${findingId}:${sourceRunId}`}
          sourceRunId={sourceRunId}
          onRetest={onRetest}
          retesting={retesting}
        />
      )}
      {error && (
        <Alert tone="danger" role="alert" testId="finding-retests-list-error">
          {error}
        </Alert>
      )}

      {loading && items.length === 0 ? (
        <p className="muted text-sm" data-testid="finding-retests-loading">
          正在读取复测记录…
        </p>
      ) : items.length === 0 && !error ? (
        <p className="muted text-sm" data-testid="finding-retests-empty">
          暂无复测记录。点击「重测」可新建小会话单独验证此问题。
        </p>
      ) : (
        <div className="list" data-testid="finding-retests-list">
          {items.map((item, idx) => {
            const label =
              FINDING_RETEST_OUTCOME_LABELS[item.outcome] ?? item.outcome;
            const sessionText = item.runTitle || item.runId;
            return (
              <div
                key={`${item.runId}-${item.createdAt}-${idx}`}
                className="list-item"
                style={{
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 'var(--space-2) var(--space-3)',
                }}
                data-testid={`finding-retest-item-${item.runId}`}
              >
                <div
                  className="row row-wrap"
                  style={{ gap: 'var(--space-2)', minWidth: 0 }}
                >
                  <span
                    className={`badge ${outcomeBadgeClass(item.outcome)}`}
                    data-testid={`finding-retest-outcome-${item.runId}`}
                  >
                    {label}
                  </span>
                  <button
                    type="button"
                    className="btn btn-link text-sm truncate"
                    style={{ maxWidth: 320 }}
                    onClick={() => setRoute('workbench', { runId: item.runId })}
                    title={`打开复测会话 ${sessionText}`}
                    data-testid={`finding-retest-run-link-${item.runId}`}
                  >
                    {sessionText}
                  </button>
                  {item.outcome === 'recurred' && item.recurrenceFindingId && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setRoute('finding-detail', {
                          findingId: item.recurrenceFindingId!,
                          runId: item.runId,
                        })
                      }
                      data-testid={`finding-retest-recurrence-link-${item.recurrenceFindingId}`}
                    >
                      查看本次问题
                      <AppIcon name="arrow-right" size={12} />
                    </button>
                  )}
                </div>
                <time
                  className="muted text-xs mono nowrap"
                  dateTime={item.createdAt}
                  data-testid={`finding-retest-time-${item.runId}`}
                >
                  {formatRetestTime(item.createdAt)}
                </time>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
};
