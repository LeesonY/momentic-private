import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { InputRequest, Run } from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { useApp } from '../../state/AppContext.tsx';
import { AppIcon, type AppIconName } from '../ui/AppIcon.tsx';
import { sessionTitle } from '../sessions/sessionMeta.ts';
import { isUnauthenticatedApiError } from '../session/workbenchState.ts';

const POLL_INTERVAL_MS = 30_000;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const NOTIFIED_EVENTS_STORAGE_KEY = 'lqa_notified_events_v1';
const MAX_STORED_EVENT_KEYS = 500;
const MAX_VISIBLE_TOASTS = 6;
const MAX_STORED_TOASTS = 60;

export const INPUT_REQUEST_RESOLVED_EVENT = 'lqa:input-request-resolved';

export interface InputRequestResolvedDetail {
  runId?: string;
  inputRequestId?: string;
}

const TERMINAL_RUN_STATUSES = new Set<Run['status']>([
  'completed',
  'failed',
  'cancelled',
]);

interface ScopeTrackingState {
  baselineDone: boolean;
  baselineAt: number;
  activeRunIds: Set<string>;
  inputBaselinedRunIds: Set<string>;
}

interface WatcherToast {
  id: string;
  runId: string;
  kind: 'finished' | 'question';
  inputRequestId?: string;
  scopeKey?: string;
  tone: 'success' | 'danger' | 'warning' | 'ai';
  icon: AppIconName;
  title: string;
  body: string;
}

function readNotifiedEvents(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.sessionStorage.getItem(NOTIFIED_EVENTS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed
        .filter((item): item is string => typeof item === 'string')
        .slice(-MAX_STORED_EVENT_KEYS),
    );
  } catch {
    return new Set();
  }
}

function rememberNotifiedEvent(events: Set<string>, eventKey: string): boolean {
  if (events.has(eventKey)) return false;
  if (events.size >= MAX_STORED_EVENT_KEYS) {
    const oldestEvent = events.values().next().value;
    if (oldestEvent !== undefined) events.delete(oldestEvent);
  }
  events.add(eventKey);
  return true;
}

function writeNotifiedEvents(events: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    const arr = Array.from(events);
    const bounded =
      arr.length > MAX_STORED_EVENT_KEYS
        ? arr.slice(arr.length - MAX_STORED_EVENT_KEYS)
        : arr;
    window.sessionStorage.setItem(
      NOTIFIED_EVENTS_STORAGE_KEY,
      JSON.stringify(bounded),
    );
  } catch {
    // Ignore storage quota or restricted-context errors
  }
}

function stripTitleBadge(title: string): string {
  return title.replace(/^\(\d+\)\s+/, '');
}

function applyTitleBadge(unreadCount: number): void {
  if (typeof document === 'undefined') return;
  const cleanTitle = stripTitleBadge(document.title) || 'LocalQA';
  document.title =
    unreadCount > 0 ? `(${unreadCount}) ${cleanTitle}` : cleanTitle;
}

function playGentleBeep(): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();

    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(880, ctx.currentTime);

    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.16);

    oscillator.connect(gain);
    gain.connect(ctx.destination);

    oscillator.start(ctx.currentTime);
    oscillator.stop(ctx.currentTime + 0.16);

    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 300);
  } catch {
    // Ignore browser autoplay / audio context restrictions
  }
}

function buildRunFinishedToast(
  run: Run,
  eventKey: string,
  scopeKey?: string,
): WatcherToast {
  const name = sessionTitle(run);
  if (run.status === 'completed') {
    const partial = run.completion === 'partial';
    return {
      id: eventKey,
      runId: run.id,
      kind: 'finished',
      scopeKey,
      tone: partial ? 'warning' : 'success',
      icon: 'check-circle',
      title: partial ? '会话部分完成' : '会话已完成',
      body: name,
    };
  }
  if (run.status === 'cancelled') {
    return {
      id: eventKey,
      runId: run.id,
      kind: 'finished',
      scopeKey,
      tone: 'warning',
      icon: 'x-circle',
      title: '会话已停止',
      body: name,
    };
  }
  return {
    id: eventKey,
    runId: run.id,
    kind: 'finished',
    scopeKey,
    tone: 'danger',
    icon: 'x-circle',
    title: '会话未完成',
    body: name,
  };
}

function buildQuestionToast(
  run: Run,
  input: InputRequest,
  eventKey: string,
  scopeKey?: string,
): WatcherToast {
  const name = sessionTitle(run);
  const promptSnippet =
    input.prompt.length > 80 ? `${input.prompt.slice(0, 80)}…` : input.prompt;
  return {
    id: eventKey,
    runId: run.id,
    kind: 'question',
    inputRequestId: input.id,
    scopeKey,
    tone: 'ai',
    icon: 'alert-circle',
    title: '主 AI 有待回答提问',
    body: promptSnippet ? `${name}：${promptSnippet}` : name,
  };
}

function getToneAccentColor(tone: WatcherToast['tone']): string {
  switch (tone) {
    case 'success':
      return 'var(--color-success)';
    case 'danger':
      return 'var(--color-danger)';
    case 'warning':
      return 'var(--color-warning)';
    case 'ai':
      return 'var(--color-ai)';
  }
}

function isToastVisibleInScope(
  toast: WatcherToast,
  scopeKey: string | null,
): boolean {
  return toast.kind === 'finished' || toast.scopeKey === scopeKey;
}

function getVisibleToastsForScope(
  toasts: WatcherToast[],
  scopeKey: string | null,
): WatcherToast[] {
  return toasts
    .filter((item) => isToastVisibleInScope(item, scopeKey))
    .slice(0, MAX_VISIBLE_TOASTS);
}

function boundStoredToasts(items: WatcherToast[]): {
  kept: WatcherToast[];
  evictedIds: string[];
} {
  const kept: WatcherToast[] = [];
  const evictedIds: string[] = [];
  let finishedCount = 0;
  const questionCountByScope = new Map<string, number>();

  for (const item of items) {
    if (kept.length >= MAX_STORED_TOASTS) {
      evictedIds.push(item.id);
      continue;
    }
    if (item.kind === 'finished') {
      if (finishedCount >= MAX_VISIBLE_TOASTS) {
        evictedIds.push(item.id);
        continue;
      }
      finishedCount += 1;
      kept.push(item);
    } else {
      const key = item.scopeKey ?? '';
      const count = questionCountByScope.get(key) ?? 0;
      if (count >= MAX_VISIBLE_TOASTS) {
        evictedIds.push(item.id);
        continue;
      }
      questionCountByScope.set(key, count + 1);
      kept.push(item);
    }
  }

  return { kept, evictedIds };
}

export const SessionNotificationWatcher: React.FC = () => {
  const {
    currentProject,
    currentUser,
    setRoute,
    getSessionGeneration,
    expireSession,
  } = useApp();
  const currentScopeKey =
    currentProject?.id && currentUser?.id
      ? `${currentUser.id}:${currentProject.id}`
      : null;

  const [toasts, setToasts] = useState<WatcherToast[]>([]);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [desktopPermission, setDesktopPermission] =
    useState<NotificationPermission>(() => {
      if (
        typeof window !== 'undefined' &&
        window.isSecureContext &&
        'Notification' in window
      ) {
        return Notification.permission;
      }
      return 'denied';
    });

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  const setRouteRef = useRef(setRoute);
  setRouteRef.current = setRoute;

  const toastsRef = useRef<WatcherToast[]>([]);
  const unreadToastIdsRef = useRef<Set<string>>(new Set());
  const unreadCountRef = useRef(0);
  const notifiedEventsRef = useRef<Set<string> | null>(null);
  const alertedQuestionKeysRef = useRef<Set<string>>(new Set());
  const dismissedEventKeysRef = useRef<Set<string>>(new Set());
  const resolvedInputIdsRef = useRef<Set<string>>(new Set());
  const desktopNotificationsRef = useRef<Map<string, Notification>>(new Map());
  const scopeStateMapRef = useRef<Map<string, ScopeTrackingState>>(new Map());
  const activeScopeKeyRef = useRef<string | null>(null);

  // The previous poll must be stale at commit, not only after the next
  // passive effect (a pending 401 can settle in between).
  useLayoutEffect(() => {
    activeScopeKeyRef.current = currentScopeKey;
    return () => {
      activeScopeKeyRef.current = null;
    };
  }, [currentScopeKey]);

  const closeDesktopNotification = useCallback((toastId: string) => {
    const existing = desktopNotificationsRef.current.get(toastId);
    if (!existing) return;
    desktopNotificationsRef.current.delete(toastId);
    try {
      existing.close?.();
    } catch {
      // Ignore notification close errors
    }
  }, []);

  const syncUnreadBadge = useCallback(() => {
    const visibleInScope = getVisibleToastsForScope(
      toastsRef.current,
      activeScopeKeyRef.current,
    );
    let nextCount = 0;
    for (const toast of visibleInScope) {
      if (unreadToastIdsRef.current.has(toast.id)) {
        nextCount += 1;
      }
    }
    unreadCountRef.current = nextCount;
    applyTitleBadge(nextCount);
  }, []);

  const clearUnreadBadge = useCallback(() => {
    const activeScopeKey = activeScopeKeyRef.current;
    const allIds = new Set<string>();
    for (const toast of toastsRef.current) {
      allIds.add(toast.id);
      if (isToastVisibleInScope(toast, activeScopeKey)) {
        unreadToastIdsRef.current.delete(toast.id);
      }
    }
    for (const id of Array.from(unreadToastIdsRef.current)) {
      if (!allIds.has(id)) {
        unreadToastIdsRef.current.delete(id);
      }
    }
    if (unreadCountRef.current !== 0) {
      unreadCountRef.current = 0;
    }
    applyTitleBadge(0);
  }, []);

  const reconcileToasts = useCallback(
    (
      shouldRemove?: (toast: WatcherToast) => boolean,
      addedToasts: WatcherToast[] = [],
      silentToasts: WatcherToast[] = [],
    ): WatcherToast[] => {
      const prevToasts = toastsRef.current;
      const keptToasts: WatcherToast[] = [];
      const removedIds: string[] = [];

      for (const item of prevToasts) {
        if (shouldRemove?.(item)) {
          removedIds.push(item.id);
          unreadToastIdsRef.current.delete(item.id);
          alertedQuestionKeysRef.current.delete(item.id);
        } else {
          keptToasts.push(item);
        }
      }

      for (const id of removedIds) {
        closeDesktopNotification(id);
      }

      const existingIds = new Set(keptToasts.map((item) => item.id));
      const uniqueNew: WatcherToast[] = [];
      for (const item of addedToasts) {
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id);
          uniqueNew.push(item);
        }
      }

      const uniqueSilent: WatcherToast[] = [];
      for (const item of silentToasts) {
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id);
          uniqueSilent.push(item);
        }
      }

      if (
        removedIds.length === 0 &&
        uniqueNew.length === 0 &&
        uniqueSilent.length === 0
      ) {
        return [];
      }

      const { kept: nextToasts, evictedIds } = boundStoredToasts([
        ...uniqueNew,
        ...keptToasts,
        ...uniqueSilent,
      ]);

      for (const id of evictedIds) {
        closeDesktopNotification(id);
      }

      const sameList =
        nextToasts.length === prevToasts.length &&
        nextToasts.every((item, idx) => item.id === prevToasts[idx]?.id);
      if (sameList && removedIds.length === 0 && uniqueNew.length === 0) {
        return [];
      }

      const retainedIds = new Set(nextToasts.map((item) => item.id));
      const retainedNew: WatcherToast[] = [];
      for (const item of uniqueNew) {
        if (retainedIds.has(item.id)) {
          unreadToastIdsRef.current.add(item.id);
          retainedNew.push(item);
        }
      }
      for (const id of Array.from(unreadToastIdsRef.current)) {
        if (!retainedIds.has(id)) {
          unreadToastIdsRef.current.delete(id);
        }
      }

      toastsRef.current = nextToasts;
      setToasts(nextToasts);
      syncUnreadBadge();

      return retainedNew;
    },
    [closeDesktopNotification, syncUnreadBadge],
  );

  // Restore document.title when user returns to page and clean up on unmount
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        clearUnreadBadge();
      }
    };
    const handleWindowFocus = () => {
      clearUnreadBadge();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
      applyTitleBadge(0);
    };
  }, [clearUnreadBadge]);

  // Immediately clear resolved question toast & sync title badge when answered on this page
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }

    const handleInputResolved = (event: Event) => {
      const detail = (event as CustomEvent<InputRequestResolvedDetail>).detail;
      const resolvedInputId =
        typeof detail?.inputRequestId === 'string' && detail.inputRequestId
          ? detail.inputRequestId
          : undefined;
      const resolvedRunId =
        typeof detail?.runId === 'string' && detail.runId
          ? detail.runId
          : undefined;
      if (!resolvedInputId && !resolvedRunId) return;

      if (resolvedInputId) {
        rememberNotifiedEvent(resolvedInputIdsRef.current, resolvedInputId);
        alertedQuestionKeysRef.current.delete(
          `input_pending:${resolvedInputId}`,
        );
        const notifiedSet =
          notifiedEventsRef.current ??
          (notifiedEventsRef.current = readNotifiedEvents());
        if (
          rememberNotifiedEvent(notifiedSet, `input_pending:${resolvedInputId}`)
        ) {
          writeNotifiedEvents(notifiedSet);
        }
      }

      reconcileToasts((item) => {
        if (item.kind !== 'question') return false;
        if (resolvedRunId && item.runId !== resolvedRunId) return false;
        if (resolvedInputId) {
          return (
            item.inputRequestId === resolvedInputId ||
            item.id === `input_pending:${resolvedInputId}`
          );
        }
        return true;
      });
    };

    window.addEventListener(INPUT_REQUEST_RESOLVED_EVENT, handleInputResolved);
    return () => {
      window.removeEventListener?.(
        INPUT_REQUEST_RESOLVED_EVENT,
        handleInputResolved,
      );
    };
  }, [reconcileToasts]);

  const dismissToast = useCallback(
    (toastId: string) => {
      rememberNotifiedEvent(dismissedEventKeysRef.current, toastId);
      alertedQuestionKeysRef.current.delete(toastId);
      reconcileToasts((item) => item.id === toastId);
    },
    [reconcileToasts],
  );

  const handleOpenToastRun = useCallback(
    (toast: WatcherToast) => {
      rememberNotifiedEvent(dismissedEventKeysRef.current, toast.id);
      alertedQuestionKeysRef.current.delete(toast.id);
      reconcileToasts((item) => item.id === toast.id);
      clearUnreadBadge();
      setRouteRef.current('workbench', { runId: toast.runId });
    },
    [clearUnreadBadge, reconcileToasts],
  );

  const dispatchDesktopNotification = useCallback(
    (toast: WatcherToast) => {
      if (
        typeof window === 'undefined' ||
        !window.isSecureContext ||
        !('Notification' in window) ||
        Notification.permission !== 'granted'
      ) {
        return;
      }
      try {
        const notification = new Notification(toast.title, {
          body: toast.body,
          tag: toast.id,
        });
        desktopNotificationsRef.current.set(toast.id, notification);
        notification.onclose = () => {
          if (desktopNotificationsRef.current.get(toast.id) === notification) {
            desktopNotificationsRef.current.delete(toast.id);
          }
        };
        notification.onclick = () => {
          window.focus();
          rememberNotifiedEvent(dismissedEventKeysRef.current, toast.id);
          alertedQuestionKeysRef.current.delete(toast.id);
          reconcileToasts((item) => item.id === toast.id);
          clearUnreadBadge();
          setRouteRef.current('workbench', { runId: toast.runId });
          notification.close();
        };
      } catch {
        // Ignore environments where Notification constructor is unsupported
      }
    },
    [clearUnreadBadge, reconcileToasts],
  );

  useEffect(() => {
    const projectId = currentProject?.id;
    const userId = currentUser?.id;
    const nextScopeKey = projectId && userId ? `${userId}:${projectId}` : null;

    for (const item of toastsRef.current) {
      if (item.kind === 'question' && item.scopeKey !== nextScopeKey) {
        closeDesktopNotification(item.id);
      }
    }
    syncUnreadBadge();

    if (!projectId || !userId || !nextScopeKey) {
      return;
    }

    const scopeKey = nextScopeKey;

    let cancelled = false;
    let inFlight = false;
    const isCurrentPoll = (generation: number) =>
      !cancelled &&
      activeScopeKeyRef.current === scopeKey &&
      getSessionGeneration() === generation;

    const stopForExpiredSession = (generation: number) => {
      if (!isCurrentPoll(generation) || !expireSession(generation)) return;
      cancelled = true;
      window.clearInterval(timer);
    };

    const getOrCreateScopeState = (): ScopeTrackingState => {
      let existing = scopeStateMapRef.current.get(scopeKey);
      if (!existing) {
        existing = {
          baselineDone: false,
          baselineAt: 0,
          activeRunIds: new Set(),
          inputBaselinedRunIds: new Set(),
        };
        scopeStateMapRef.current.set(scopeKey, existing);
      }
      return existing;
    };

    const pollOnce = async () => {
      const generation = getSessionGeneration();
      if (generation === null || inFlight || !isCurrentPoll(generation)) return;
      inFlight = true;

      try {
        const page = await defaultApiClient.listRuns({
          projectId,
          limit: 50,
        });
        if (!isCurrentPoll(generation)) return;

        const runById = new Map<string, Run>(
          page.items.map((run) => [run.id, run]),
        );

        const now = Date.now();
        const recentOwnRuns = page.items.filter((run) => {
          if (run.creatorId !== userId) return false;
          const createdMs = Date.parse(run.createdAt);
          return (
            Number.isFinite(createdMs) && now - createdMs <= RECENT_WINDOW_MS
          );
        });

        const activeRuns = recentOwnRuns.filter(
          (run) => !TERMINAL_RUN_STATUSES.has(run.status),
        );
        const terminalRuns = recentOwnRuns.filter((run) =>
          TERMINAL_RUN_STATUSES.has(run.status),
        );

        const scopeState = getOrCreateScopeState();
        const notifiedSet =
          notifiedEventsRef.current ??
          (notifiedEventsRef.current = readNotifiedEvents());
        let storageMutated = false;

        const inputPollTargets: Array<{ run: Run; checkOnly: boolean }> = [];
        const scheduledInputRunIds = new Set<string>();
        for (const run of activeRuns) {
          if (run.status === 'cancelling') continue;
          scheduledInputRunIds.add(run.id);
          inputPollTargets.push({ run, checkOnly: false });
        }
        for (const toast of toastsRef.current) {
          if (toast.kind !== 'question') continue;
          if (toast.scopeKey !== scopeKey) continue;
          if (scheduledInputRunIds.has(toast.runId)) continue;
          const latestRun = runById.get(toast.runId);
          if (
            !latestRun ||
            TERMINAL_RUN_STATUSES.has(latestRun.status) ||
            latestRun.status === 'cancelling'
          ) {
            continue;
          }
          scheduledInputRunIds.add(toast.runId);
          inputPollTargets.push({ run: latestRun, checkOnly: true });
        }

        const inputResults = await Promise.allSettled(
          inputPollTargets.map(async ({ run, checkOnly }) => ({
            run,
            checkOnly,
            page: await defaultApiClient.listRunInputs(run.id),
          })),
        );
        if (!isCurrentPoll(generation)) return;
        if (
          inputResults.some(
            (result) =>
              result.status === 'rejected' &&
              isUnauthenticatedApiError(result.reason),
          )
        ) {
          stopForExpiredSession(generation);
          return;
        }

        const fulfilledPendingIdsByRun = new Map<string, Set<string>>();
        for (const result of inputResults) {
          if (result.status !== 'fulfilled') continue;
          const { run, page: inputPage } = result.value;
          const pendingIds = new Set(
            inputPage.items
              .filter(
                (input) =>
                  input.status === 'pending' &&
                  !resolvedInputIdsRef.current.has(input.id),
              )
              .map((input) => input.id),
          );
          fulfilledPendingIdsByRun.set(run.id, pendingIds);
        }

        const shouldRemoveResolvedQuestion = (item: WatcherToast): boolean => {
          if (item.kind !== 'question') return false;
          if (item.scopeKey !== scopeKey) return false;

          const targetInputId =
            item.inputRequestId ??
            (item.id.startsWith('input_pending:')
              ? item.id.slice('input_pending:'.length)
              : undefined);
          if (targetInputId && resolvedInputIdsRef.current.has(targetInputId)) {
            return true;
          }

          const latestRun = runById.get(item.runId);
          if (!latestRun) {
            return true;
          }
          if (
            TERMINAL_RUN_STATUSES.has(latestRun.status) ||
            latestRun.status === 'cancelling'
          ) {
            return true;
          }

          const pendingIds = fulfilledPendingIdsByRun.get(item.runId);
          if (pendingIds !== undefined) {
            if (!targetInputId || !pendingIds.has(targetInputId)) {
              return true;
            }
          }
          return false;
        };

        if (!scopeState.baselineDone) {
          // Baseline snapshot: record all existing finished runs & pending inputs WITHOUT alerting
          for (const run of terminalRuns) {
            const eventKey = `run_done:${run.id}:${run.status}`;
            if (rememberNotifiedEvent(notifiedSet, eventKey)) {
              storageMutated = true;
            }
          }

          for (const run of activeRuns) {
            scopeState.activeRunIds.add(run.id);
          }

          for (const result of inputResults) {
            if (result.status !== 'fulfilled' || result.value.checkOnly) {
              continue;
            }
            const { run, page: inputPage } = result.value;
            scopeState.inputBaselinedRunIds.add(run.id);
            for (const input of inputPage.items) {
              if (input.status === 'pending') {
                const inputKey = `input_pending:${input.id}`;
                if (rememberNotifiedEvent(notifiedSet, inputKey)) {
                  storageMutated = true;
                }
              }
            }
          }

          scopeState.baselineDone = true;
          scopeState.baselineAt = now;
          if (storageMutated) {
            writeNotifiedEvents(notifiedSet);
          }
          if (toastsRef.current.length > 0) {
            reconcileToasts(shouldRemoveResolvedQuestion);
          }
          return;
        }

        // Subsequent polls: detect active->terminal transitions and newly appearing pending questions
        const firedToasts: WatcherToast[] = [];
        const silentRestoredToasts: WatcherToast[] = [];

        for (const run of terminalRuns) {
          const wasTrackedActive = scopeState.activeRunIds.has(run.id);
          if (wasTrackedActive) {
            scopeState.activeRunIds.delete(run.id);
          }
          scopeState.inputBaselinedRunIds.delete(run.id);

          const createdMs = Date.parse(run.createdAt);
          const createdAfterBaseline =
            Number.isFinite(createdMs) && createdMs > scopeState.baselineAt;

          const eventKey = `run_done:${run.id}:${run.status}`;
          if (
            !dismissedEventKeysRef.current.has(eventKey) &&
            (wasTrackedActive || createdAfterBaseline) &&
            rememberNotifiedEvent(notifiedSet, eventKey)
          ) {
            storageMutated = true;
            firedToasts.push(buildRunFinishedToast(run, eventKey, scopeKey));
          }
        }

        for (const run of activeRuns) {
          scopeState.activeRunIds.add(run.id);
        }

        for (const result of inputResults) {
          if (result.status !== 'fulfilled' || result.value.checkOnly) {
            continue;
          }
          const { run, page: inputPage } = result.value;
          const createdMs = Date.parse(run.createdAt);
          const existedAtBaseline =
            Number.isFinite(createdMs) && createdMs <= scopeState.baselineAt;

          if (
            existedAtBaseline &&
            !scopeState.inputBaselinedRunIds.has(run.id)
          ) {
            scopeState.inputBaselinedRunIds.add(run.id);
            for (const input of inputPage.items) {
              if (input.status === 'pending') {
                const inputKey = `input_pending:${input.id}`;
                if (rememberNotifiedEvent(notifiedSet, inputKey)) {
                  storageMutated = true;
                }
              }
            }
            continue;
          }

          scopeState.inputBaselinedRunIds.add(run.id);
          for (const input of inputPage.items) {
            if (input.status !== 'pending') continue;
            const inputKey = `input_pending:${input.id}`;
            if (
              resolvedInputIdsRef.current.has(input.id) ||
              dismissedEventKeysRef.current.has(inputKey)
            ) {
              if (rememberNotifiedEvent(notifiedSet, inputKey)) {
                storageMutated = true;
              }
              continue;
            }
            if (rememberNotifiedEvent(notifiedSet, inputKey)) {
              storageMutated = true;
              rememberNotifiedEvent(alertedQuestionKeysRef.current, inputKey);
              firedToasts.push(
                buildQuestionToast(run, input, inputKey, scopeKey),
              );
            } else if (
              alertedQuestionKeysRef.current.has(inputKey) &&
              !toastsRef.current.some((item) => item.id === inputKey)
            ) {
              silentRestoredToasts.push(
                buildQuestionToast(run, input, inputKey, scopeKey),
              );
            }
          }
        }

        if (storageMutated) {
          writeNotifiedEvents(notifiedSet);
        }

        const newlyAdded = reconcileToasts(
          shouldRemoveResolvedQuestion,
          firedToasts,
          silentRestoredToasts,
        );

        if (newlyAdded.length > 0) {
          if (soundEnabledRef.current) {
            playGentleBeep();
          }

          for (const toast of newlyAdded) {
            dispatchDesktopNotification(toast);
          }
        }
      } catch (error) {
        if (isUnauthenticatedApiError(error)) stopForExpiredSession(generation);
        // Ignore transient background polling errors
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => {
      void pollOnce();
    }, POLL_INTERVAL_MS);
    void pollOnce();

    return () => {
      if (!cancelled) window.clearInterval(timer);
      cancelled = true;
    };
  }, [
    closeDesktopNotification,
    currentProject?.id,
    currentUser?.id,
    dispatchDesktopNotification,
    expireSession,
    getSessionGeneration,
    reconcileToasts,
    syncUnreadBadge,
  ]);

  const canRequestDesktopPermission =
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    'Notification' in window &&
    desktopPermission === 'default';

  const handleRequestDesktopPermission = async () => {
    if (!canRequestDesktopPermission) return;
    try {
      const next = await Notification.requestPermission();
      setDesktopPermission(next);
    } catch {
      // Ignore permission request failure
    }
  };

  const handleToggleSound = () => {
    setSoundEnabled((prev) => {
      const next = !prev;
      if (next) {
        playGentleBeep();
      }
      return next;
    });
  };

  const visibleToasts = getVisibleToastsForScope(toasts, currentScopeKey);

  if (visibleToasts.length === 0) return null;

  return (
    <aside
      aria-live="polite"
      aria-label="会话提醒"
      data-testid="session-notification-toast-container"
      style={{
        position: 'fixed',
        bottom: 'calc(var(--space-3) + 88px)',
        right: 16,
        // Stay below the queue's z-index-10 reason bar if it needs extra height.
        zIndex: 9,
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--space-2)',
        width: 'min(360px, calc(100vw - 32px))',
        pointerEvents: 'none',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          gap: 6,
          pointerEvents: 'auto',
        }}
      >
        {canRequestDesktopPermission && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="btn-enable-desktop-notification"
            onClick={() => void handleRequestDesktopPermission()}
            style={{ boxShadow: 'var(--shadow-md)' }}
          >
            开启桌面通知
          </button>
        )}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-pressed={soundEnabled}
          data-testid="btn-toggle-notification-sound"
          onClick={handleToggleSound}
          style={{ boxShadow: 'var(--shadow-md)' }}
        >
          {soundEnabled ? '提示音：开' : '提示音：关'}
        </button>
      </div>

      {visibleToasts
        .slice()
        .reverse()
        .map((toast) => {
          const accent = getToneAccentColor(toast.tone);
          return (
            <div
              key={toast.id}
              data-testid={`session-toast-${toast.id}`}
              style={{
                pointerEvents: 'auto',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 'var(--space-2)',
                padding: '10px 12px',
                background: 'var(--color-bg-elevated)',
                border: '1px solid var(--color-border-strong)',
                borderLeft: `3px solid ${accent}`,
                borderRadius: 'var(--radius-lg)',
                boxShadow: 'var(--shadow-lg)',
                color: 'var(--color-text-main)',
              }}
            >
              <button
                type="button"
                data-testid={`btn-open-toast-run-${toast.runId}`}
                onClick={() => handleOpenToastRun(toast)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 'var(--space-2)',
                  padding: 0,
                  border: 0,
                  background: 'transparent',
                  color: 'inherit',
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                <span style={{ color: accent, marginTop: 2, flexShrink: 0 }}>
                  <AppIcon name={toast.icon} size={16} />
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    style={{
                      display: 'block',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 600,
                      lineHeight: 1.4,
                    }}
                  >
                    {toast.title}
                  </span>
                  <span
                    style={{
                      display: 'block',
                      marginTop: 2,
                      fontSize: 'var(--text-xs)',
                      color: 'var(--color-text-muted)',
                      lineHeight: 1.5,
                      wordBreak: 'break-word',
                    }}
                  >
                    {toast.body}
                  </span>
                  <span
                    style={{
                      display: 'inline-block',
                      marginTop: 4,
                      fontSize: 'var(--text-xs)',
                      color: 'var(--color-text-subtle)',
                    }}
                  >
                    点击查看会话 →
                  </span>
                </span>
              </button>

              <button
                type="button"
                className="lqa-icon-button"
                aria-label="关闭提醒"
                title="关闭提醒"
                data-testid={`btn-dismiss-toast-${toast.id}`}
                onClick={() => dismissToast(toast.id)}
                style={{
                  width: 24,
                  height: 24,
                  marginTop: -2,
                  marginRight: -4,
                }}
              >
                ×
              </button>
            </div>
          );
        })}
    </aside>
  );
};
