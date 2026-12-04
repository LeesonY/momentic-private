import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { FindingRetestRecord, Run } from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { useApp } from '../../state/AppContext.tsx';
import { Section } from '../ui/Section.tsx';
import { Alert } from '../ui/Alert.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';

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

export interface UseFindingRetestResult {
  retesting: boolean;
  retestNoticeRun: Run | null;
  retestError: string | null;
  retests: FindingRetestRecord[];
  loadingRetests: boolean;
  retestsError: string | null;
  triggerRetest: () => Promise<Run | null>;
  refreshRetests: () => Promise<void>;
  clearRetestFeedback: () => void;
}

export function useFindingRetest(
  findingId: string | null,
): UseFindingRetestResult {
  const [retesting, setRetesting] = useState(false);
  const [retestNoticeRun, setRetestNoticeRun] = useState<Run | null>(null);
  const [retestError, setRetestError] = useState<string | null>(null);
  const [retests, setRetests] = useState<FindingRetestRecord[]>([]);
  const [loadingRetests, setLoadingRetests] = useState(false);
  const [retestsError, setRetestsError] = useState<string | null>(null);

  const activeFindingIdRef = useRef<string | null>(findingId);
  activeFindingIdRef.current = findingId;
  const retestingRef = useRef(false);
  const fetchSeqRef = useRef(0);

  const loadRetests = useCallback(async (targetId: string) => {
    const seq = ++fetchSeqRef.current;
    setLoadingRetests(true);
    setRetestsError(null);
    try {
      const page = await defaultApiClient.listFindingRetests(targetId);
      if (
        activeFindingIdRef.current === targetId &&
        seq === fetchSeqRef.current
      ) {
        setRetests(sortRetestsNewestFirst(page.items));
      }
    } catch (err) {
      if (
        activeFindingIdRef.current === targetId &&
        seq === fetchSeqRef.current
      ) {
        setRetestsError(
          err instanceof Error && err.message
            ? err.message
            : '读取复测记录失败，请稍后重试',
        );
      }
    } finally {
      if (
        activeFindingIdRef.current === targetId &&
        seq === fetchSeqRef.current
      ) {
        setLoadingRetests(false);
      }
    }
  }, []);

  useEffect(() => {
    retestingRef.current = false;
    setRetesting(false);
    setRetestNoticeRun(null);
    setRetestError(null);
    setRetests([]);
    setRetestsError(null);

    if (!findingId) {
      setLoadingRetests(false);
      return;
    }

    void loadRetests(findingId);
  }, [findingId, loadRetests]);

  const refreshRetests = useCallback(async () => {
    if (!activeFindingIdRef.current) return;
    await loadRetests(activeFindingIdRef.current);
  }, [loadRetests]);

  const triggerRetest = useCallback(async (): Promise<Run | null> => {
    const targetId = activeFindingIdRef.current;
    if (!targetId || retestingRef.current) return null;

    retestingRef.current = true;
    setRetesting(true);
    setRetestError(null);
    setRetestNoticeRun(null);

    try {
      const newRun = await defaultApiClient.retestFinding(targetId);
      if (activeFindingIdRef.current === targetId) {
        setRetestNoticeRun(newRun);
        await loadRetests(targetId);
      }
      return newRun;
    } catch (err) {
      if (activeFindingIdRef.current === targetId) {
        setRetestError(
          err instanceof Error && err.message
            ? err.message
            : '发起复测失败，请稍后重试',
        );
      }
      return null;
    } finally {
      if (activeFindingIdRef.current === targetId) {
        retestingRef.current = false;
        setRetesting(false);
      } else {
        retestingRef.current = false;
      }
    }
  }, [loadRetests]);

  const clearRetestFeedback = useCallback(() => {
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
}

export const FindingRetestNotice: React.FC<FindingRetestNoticeProps> = ({
  retestNoticeRun,
  retestError,
}) => {
  const { setRoute } = useApp();

  if (!retestNoticeRun && !retestError) return null;

  return (
    <>
      {retestNoticeRun && (
        <Alert
          tone="success"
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
              前往新会话
              <AppIcon name="arrow-right" size={12} />
            </button>
          }
        >
          已开始复测（新会话：
          <code>{retestNoticeRun.title || retestNoticeRun.id}</code>）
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

export interface FindingRetestsSectionProps {
  findingId: string;
  items?: FindingRetestRecord[];
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
  compact?: boolean;
}

export const FindingRetestsSection: React.FC<FindingRetestsSectionProps> = ({
  findingId,
  items: externalItems,
  loading: externalLoading,
  error: externalError,
  onRefresh,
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
