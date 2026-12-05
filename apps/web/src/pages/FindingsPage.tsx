import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Finding,
  ProjectFindingPage,
  ProjectFindingRow,
} from '@localqa/contracts';
import { defaultApiClient } from '../api/index.ts';
import { useApp } from '../state/AppContext.tsx';
import { Page } from '../components/layout/Page.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { Alert } from '../components/ui/Alert.tsx';
import { AppIcon } from '../components/ui/AppIcon.tsx';
import { relativeTime } from '../components/sessions/sessionMeta.ts';
import { FindingTriageQueue } from '../components/findings/FindingTriageQueue.tsx';
import {
  findingStatusLabel,
  reviewStateLabel,
  severityLabel,
  zentaoBadgeText,
  type ReviewState,
} from '../components/session/findingLabels.ts';

const STATES: ReviewState[] = ['needs_review', 'open', 'fixed', 'dismissed'];

type FindingsViewMode = 'list' | 'queue';

const EMPTY_FINDING_PAGE: ProjectFindingPage = {
  items: [],
  nextCursor: null,
  counts: {
    needs_review: 0,
    open: 0,
    fixed: 0,
    dismissed: 0,
  },
};

const ZENTAO_NOT_CONFIGURED_MESSAGE_RE =
  /还没有启用禅道|未启用禅道|禅道未启用|禅道未配置|没有配全|未配全|未配置禅道/;
const HAS_CHINESE_RE = /[\u4e00-\u9fff]/;

export function isZentaoNotConfiguredError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as {
    status?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const message =
    typeof candidate.message === 'string' ? candidate.message.trim() : '';
  if (candidate.status === 409 && candidate.code === 'VALIDATION_ERROR') {
    return true;
  }
  return ZENTAO_NOT_CONFIGURED_MESSAGE_RE.test(message);
}

export function formatZentaoSyncError(err: unknown): string {
  if (!err || typeof err !== 'object') {
    return '同步禅道状态失败，请稍后重试';
  }
  const candidate = err as {
    status?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const code = typeof candidate.code === 'string' ? candidate.code.trim() : '';
  const rawMessage =
    typeof candidate.message === 'string' ? candidate.message.trim() : '';
  const status =
    typeof candidate.status === 'number' ? candidate.status : undefined;

  if (isZentaoNotConfiguredError(err)) {
    return HAS_CHINESE_RE.test(rawMessage)
      ? rawMessage
      : '当前项目未启用禅道，或禅道地址、账号、密码、产品没有配全。';
  }

  if (HAS_CHINESE_RE.test(rawMessage)) {
    return rawMessage;
  }

  if (
    code === 'VERSION_CONFLICT' ||
    code === 'CONFLICT' ||
    code === 'IDEMPOTENCY_CONFLICT' ||
    rawMessage === 'VERSION_CONFLICT' ||
    rawMessage === 'CONFLICT' ||
    status === 409
  ) {
    return '同步禅道状态时发生版本冲突，请重试';
  }

  if (code === 'UNAUTHENTICATED' || status === 401) {
    return '登录状态已失效，请重新登录后重试';
  }
  if (code === 'FORBIDDEN' || status === 403) {
    return '禅道认证失败或当前账号无权限同步禅道状态，请检查配置后重试';
  }
  if (code === 'NOT_FOUND' || status === 404) {
    return '未找到当前项目或禅道同步接口，请刷新后重试';
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return '同步请求过于频繁，请稍后重试';
  }
  if (
    code === 'SERVICE_UNAVAILABLE' ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return '禅道服务暂时不可用，请稍后重试';
  }
  if (
    err instanceof TypeError ||
    /failed to fetch|network|timeout|abort|load failed/i.test(rawMessage)
  ) {
    return '网络连接异常，同步禅道状态失败，请稍后重试';
  }

  return '同步禅道状态失败，请稍后重试';
}

const zentaoPillTone = (status: string | null | undefined): string => {
  if (status === 'resolved') return 'is-success';
  if (status === 'closed') return 'is-muted';
  return 'is-info';
};

/** Every unique problem the project's sessions found, across releases: a
 * problem seen again in a later session is one row with an occurrence count,
 * not a new entry to review. */
export const FindingsPage: React.FC = () => {
  const { currentProject, routeParams, setRoute } = useApp();
  const [viewMode, setViewMode] = useState<FindingsViewMode>(() =>
    routeParams.mode === 'queue' ? 'queue' : 'list',
  );
  const [state, setState] = useState<ReviewState>('needs_review');
  const [page, setPage] = useState<ProjectFindingPage | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [zentaoEnabled, setZentaoEnabled] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState('');
  const projectId = currentProject?.id;

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const stateRef = useRef<ReviewState>(state);
  stateRef.current = state;
  const fetchSeqRef = useRef(0);

  const switchToQueueMode = () => {
    if (viewMode === 'queue') return;
    setViewMode('queue');
  };

  const refreshList =
    useCallback(async (): Promise<ProjectFindingPage | null> => {
      if (!projectId) return null;
      const seq = ++fetchSeqRef.current;
      try {
        const next = await defaultApiClient.listProjectFindings(projectId, {
          state: stateRef.current,
          limit: 100,
        });
        if (seq === fetchSeqRef.current) {
          setPage(next);
        }
        return next;
      } catch {
        return null;
      }
    }, [projectId]);

  const handleFindingMutated = useCallback((updated: Finding) => {
    setPage((prev) => {
      if (!prev) return prev;
      if (!prev.items.some((item) => item.finding.id === updated.id)) {
        return prev;
      }
      return {
        ...prev,
        items: prev.items.map((item) =>
          item.finding.id === updated.id ? { ...item, finding: updated } : item,
        ),
      };
    });
  }, []);

  useEffect(() => {
    setPage(null);
    setError('');
    if (!projectId) return;
    let cancelled = false;
    const seq = ++fetchSeqRef.current;
    defaultApiClient
      .listProjectFindings(projectId, { state, limit: 100 })
      .then((next) => {
        if (!cancelled && seq === fetchSeqRef.current) setPage(next);
      })
      .catch(() => {
        if (!cancelled && seq === fetchSeqRef.current) {
          setError('问题列表读取失败，请刷新后重试');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, state]);

  useEffect(() => {
    setZentaoEnabled(false);
    setSyncing(false);
    setSyncNotice('');
    if (!projectId) return;
    let cancelled = false;
    defaultApiClient
      .getZentaoSettings(projectId)
      .then(async (settings) => {
        if (cancelled) return;
        setZentaoEnabled(settings.enabled);
        if (!settings.enabled) return;
        try {
          const syncRes = await defaultApiClient.syncZentaoIssues(projectId);
          if (cancelled || syncRes.updated <= 0) return;
          // Say what changed, so a manual sync right after (0 updated) is
          // not mistaken for "nothing happened in ZenTao".
          setSyncNotice(
            `进入页面时已自动同步禅道状态：检查 ${syncRes.checked} 条，更新 ${syncRes.updated} 条`,
          );
          const seq = ++fetchSeqRef.current;
          const next = await defaultApiClient.listProjectFindings(projectId, {
            state: stateRef.current,
            limit: 100,
          });
          if (!cancelled && seq === fetchSeqRef.current) {
            setPage(next);
          }
        } catch {
          // Entering the page syncs silently; never disturb the user on error.
        }
      })
      .catch(() => {
        // Ignore Zentao settings read failure on findings list load.
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const handleSyncZentao = async () => {
    const targetProjectId = projectId;
    if (!targetProjectId || syncing) return;
    setSyncing(true);
    setSyncNotice('');
    setError('');
    try {
      const res = await defaultApiClient.syncZentaoIssues(targetProjectId);
      if (projectIdRef.current !== targetProjectId) return;
      setSyncNotice(
        res.failed > 0
          ? `检查 ${res.checked} 条，更新 ${res.updated} 条（失败 ${res.failed} 条）`
          : `检查 ${res.checked} 条，更新 ${res.updated} 条`,
      );
      const seq = ++fetchSeqRef.current;
      const next = await defaultApiClient.listProjectFindings(targetProjectId, {
        state: stateRef.current,
        limit: 100,
      });
      if (
        projectIdRef.current === targetProjectId &&
        seq === fetchSeqRef.current
      ) {
        setPage(next);
      }
    } catch (err) {
      if (projectIdRef.current !== targetProjectId) return;
      if (isZentaoNotConfiguredError(err)) {
        setZentaoEnabled(false);
      }
      setError(formatZentaoSyncError(err));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setSyncing(false);
      }
    }
  };

  const loadMore = async () => {
    if (!projectId || !page?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await defaultApiClient.listProjectFindings(projectId, {
        state,
        limit: 100,
        cursor: page.nextCursor,
      });
      setPage({
        ...next,
        items: [
          ...page.items,
          ...next.items.filter(
            (row) =>
              !page.items.some((item) => item.finding.id === row.finding.id),
          ),
        ],
      });
    } catch {
      setError('更多问题读取失败，请重试');
    } finally {
      setLoadingMore(false);
    }
  };

  const open = (row: ProjectFindingRow) =>
    setRoute('finding-detail', {
      findingId: row.finding.id,
      runId: row.finding.runId,
      from: 'findings',
    });

  return (
    <Page
      testId="findings-page"
      title="问题"
      width="wide"
      actions={
        currentProject && zentaoEnabled ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={syncing}
            onClick={() => void handleSyncZentao()}
            data-testid="btn-sync-zentao"
          >
            <AppIcon name="refresh" size={14} />
            {syncing ? '同步中…' : '同步禅道状态'}
          </button>
        ) : undefined
      }
    >
      {!currentProject ? (
        <EmptyState icon="folder" title="请先选择或创建项目" />
      ) : (
        <>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 'var(--space-2)',
            }}
          >
            <div className="segmented mo-status-tabs" role="tablist">
              {STATES.map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={state === key}
                  className={state === key ? 'is-active' : ''}
                  onClick={() => setState(key)}
                  data-testid={`findings-filter-${key}`}
                >
                  {reviewStateLabel[key]}
                  {page ? ` ${page.counts[key]}` : ''}
                </button>
              ))}
            </div>
            <div
              className="segmented"
              role="group"
              aria-label="问题视图模式"
              data-testid="findings-view-mode"
            >
              <button
                type="button"
                aria-pressed={viewMode === 'list'}
                className={viewMode === 'list' ? 'is-active' : ''}
                onClick={() => setViewMode('list')}
                data-testid="findings-mode-list"
              >
                列表
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'queue'}
                className={viewMode === 'queue' ? 'is-active' : ''}
                onClick={switchToQueueMode}
                data-testid="findings-mode-queue"
              >
                审核队列
              </button>
            </div>
          </div>
          {syncNotice && (
            <Alert
              tone="info"
              role="status"
              testId="findings-zentao-sync-notice"
            >
              {syncNotice}
            </Alert>
          )}
          {error && (
            <Alert tone="danger" role="alert" testId="findings-error-alert">
              {error}
            </Alert>
          )}
          {viewMode === 'queue' ? (
            <FindingTriageQueue
              key={currentProject.id}
              state={state}
              page={page ?? EMPTY_FINDING_PAGE}
              loading={page === null && !error}
              zentaoEnabled={zentaoEnabled}
              loadingMore={loadingMore}
              onLoadMore={() => void loadMore()}
              onRefreshList={refreshList}
              onFindingMutated={handleFindingMutated}
            />
          ) : page === null && !error ? (
            <p className="muted text-sm">正在读取问题…</p>
          ) : page && page.items.length === 0 ? (
            <EmptyState
              icon="bug"
              title={`没有${reviewStateLabel[state]}的问题`}
              description="会话里发现并确认的问题会汇总到这里；之后的会话再次遇到同一个问题时，只增加出现次数。"
            />
          ) : page ? (
            <>
              <ul className="mo-session-list" data-testid="findings-list">
                {page.items.map((row) => (
                  <li key={row.finding.id}>
                    <button
                      type="button"
                      className="mo-session-row"
                      onClick={() => open(row)}
                      title={`${row.finding.actual}\n${row.finding.id}`}
                      data-testid={`finding-row-${row.finding.id}`}
                    >
                      <AppIcon
                        name="bug"
                        size={16}
                        className={`mo-status-icon is-${row.finding.status === 'confirmed' ? 'danger' : 'warning'}`}
                      />
                      <span className="mo-session-title">
                        {row.finding.title}
                        {row.finding.recurrenceOf && (
                          <span
                            className="mo-pill is-info"
                            title="之前已关闭或无法复现，这次又出现了"
                          >
                            再次出现
                          </span>
                        )}
                        {row.finding.externalIssue && (
                          <>
                            {' '}
                            <span
                              className={`mo-pill ${zentaoPillTone(row.finding.externalIssue.status)}`}
                              data-testid={`finding-zentao-${row.finding.id}`}
                            >
                              {zentaoBadgeText(row.finding.externalIssue)}
                            </span>
                          </>
                        )}
                      </span>
                      <span className="mo-chip">
                        {severityLabel[row.finding.severity]}
                      </span>
                      <span className="mo-session-status">
                        {findingStatusLabel[row.finding.status]}
                      </span>
                      <span
                        className="mo-session-status"
                        title={`首次发现 ${new Date(row.firstSeenAt).toLocaleString()}`}
                        data-testid={`finding-occurrences-${row.finding.id}`}
                      >
                        {row.occurrences > 1
                          ? `出现 ${row.occurrences} 次`
                          : '出现 1 次'}
                      </span>
                      <span
                        className="mo-session-time"
                        title={row.lastSeenRunTitle ?? row.lastSeenRunId}
                      >
                        {relativeTime(row.lastSeenAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              <p className="mo-list-count">
                {`${page.items.length} / ${page.counts[state]} 个问题`}
              </p>
              {page.nextCursor && (
                <div className="mo-list-more">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore ? '读取中…' : '加载更多'}
                  </button>
                </div>
              )}
            </>
          ) : null}
        </>
      )}
    </Page>
  );
};
