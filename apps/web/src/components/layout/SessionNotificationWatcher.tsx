import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { InputRequest, Run } from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { useApp } from '../../state/AppContext.tsx';
import { AppIcon, type AppIconName } from '../ui/AppIcon.tsx';
import { sessionTitle } from '../sessions/sessionMeta.ts';

const POLL_INTERVAL_MS = 30_000;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const NOTIFIED_EVENTS_STORAGE_KEY = 'lqa_notified_events_v1';
const MAX_STORED_EVENT_KEYS = 500;
const MAX_VISIBLE_TOASTS = 6;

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

function buildRunFinishedToast(run: Run, eventKey: string): WatcherToast {
  const name = sessionTitle(run);
  if (run.status === 'completed') {
    const partial = run.completion === 'partial';
    return {
      id: eventKey,
      runId: run.id,
      kind: 'finished',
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
): WatcherToast {
  const name = sessionTitle(run);
  const promptSnippet =
    input.prompt.length > 80 ? `${input.prompt.slice(0, 80)}…` : input.prompt;
  return {
    id: eventKey,
    runId: run.id,
    kind: 'question',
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

export const SessionNotificationWatcher: React.FC = () => {
  const { currentProject, currentUser, setRoute } = useApp();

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

  const unreadCountRef = useRef(0);
  const notifiedEventsRef = useRef<Set<string> | null>(null);
  const scopeStateMapRef = useRef<Map<string, ScopeTrackingState>>(new Map());
  const activeScopeKeyRef = useRef<string | null>(null);

  const clearUnreadBadge = useCallback(() => {
    if (unreadCountRef.current !== 0) {
      unreadCountRef.current = 0;
    }
    applyTitleBadge(0);
  }, []);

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

  const dismissToast = useCallback(
    (toastId: string) => {
      setToasts((prev) => {
        const next = prev.filter((item) => item.id !== toastId);
        if (next.length === 0) {
          clearUnreadBadge();
        }
        return next;
      });
    },
    [clearUnreadBadge],
  );

  const handleOpenToastRun = useCallback(
    (toast: WatcherToast) => {
      clearUnreadBadge();
      setToasts((prev) => prev.filter((item) => item.id !== toast.id));
      setRouteRef.current('workbench', { runId: toast.runId });
    },
    [clearUnreadBadge],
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
        notification.onclick = () => {
          window.focus();
          clearUnreadBadge();
          setToasts((prev) => prev.filter((item) => item.id !== toast.id));
          setRouteRef.current('workbench', { runId: toast.runId });
          notification.close();
        };
      } catch {
        // Ignore environments where Notification constructor is unsupported
      }
    },
    [clearUnreadBadge],
  );

  useEffect(() => {
    const projectId = currentProject?.id;
    const userId = currentUser?.id;
    if (!projectId || !userId) {
      activeScopeKeyRef.current = null;
      return;
    }

    const scopeKey = `${userId}:${projectId}`;
    activeScopeKeyRef.current = scopeKey;

    let cancelled = false;
    let inFlight = false;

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
      if (cancelled || activeScopeKeyRef.current !== scopeKey || inFlight) {
        return;
      }
      inFlight = true;

      try {
        const page = await defaultApiClient.listRuns({
          projectId,
          limit: 50,
        });
        if (cancelled || activeScopeKeyRef.current !== scopeKey) return;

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

        const inputResults = await Promise.allSettled(
          activeRuns.map(async (run) => ({
            run,
            page: await defaultApiClient.listRunInputs(run.id),
          })),
        );
        if (cancelled || activeScopeKeyRef.current !== scopeKey) return;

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
            if (result.status !== 'fulfilled') continue;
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
          return;
        }

        // Subsequent polls: detect active->terminal transitions and newly appearing pending questions
        const firedToasts: WatcherToast[] = [];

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
            (wasTrackedActive || createdAfterBaseline) &&
            rememberNotifiedEvent(notifiedSet, eventKey)
          ) {
            storageMutated = true;
            firedToasts.push(buildRunFinishedToast(run, eventKey));
          }
        }

        for (const run of activeRuns) {
          scopeState.activeRunIds.add(run.id);
        }

        for (const result of inputResults) {
          if (result.status !== 'fulfilled') continue;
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
            if (rememberNotifiedEvent(notifiedSet, inputKey)) {
              storageMutated = true;
              firedToasts.push(buildQuestionToast(run, input, inputKey));
            }
          }
        }

        if (storageMutated) {
          writeNotifiedEvents(notifiedSet);
        }

        if (firedToasts.length > 0) {
          setToasts((prev) => {
            const existingIds = new Set(prev.map((item) => item.id));
            const uniqueNew = firedToasts.filter(
              (item) => !existingIds.has(item.id),
            );
            return [...uniqueNew, ...prev].slice(0, MAX_VISIBLE_TOASTS);
          });

          unreadCountRef.current += firedToasts.length;
          applyTitleBadge(unreadCountRef.current);

          if (soundEnabledRef.current) {
            playGentleBeep();
          }

          for (const toast of firedToasts) {
            dispatchDesktopNotification(toast);
          }
        }
      } catch {
        // Ignore transient background polling errors
      } finally {
        inFlight = false;
      }
    };

    void pollOnce();
    const timer = window.setInterval(() => {
      void pollOnce();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [currentProject?.id, currentUser?.id, dispatchDesktopNotification]);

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

  if (toasts.length === 0) return null;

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

      {toasts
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
