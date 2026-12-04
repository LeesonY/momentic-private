import React, { useEffect, useState } from 'react';
import type { ProjectFindingPage, ProjectFindingRow } from '@localqa/contracts';
import { defaultApiClient } from '../api/index.ts';
import { useApp } from '../state/AppContext.tsx';
import { Page } from '../components/layout/Page.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { Alert } from '../components/ui/Alert.tsx';
import { AppIcon } from '../components/ui/AppIcon.tsx';
import { relativeTime } from '../components/sessions/sessionMeta.ts';
import {
  findingStatusLabel,
  reviewStateLabel,
  severityLabel,
  type ReviewState,
} from '../components/session/findingLabels.ts';

const STATES: ReviewState[] = ['needs_review', 'open', 'fixed', 'dismissed'];

/** Every unique problem the project's sessions found, across releases: a
 * problem seen again in a later session is one row with an occurrence count,
 * not a new entry to review. */
export const FindingsPage: React.FC = () => {
  const { currentProject, setRoute } = useApp();
  const [state, setState] = useState<ReviewState>('needs_review');
  const [page, setPage] = useState<ProjectFindingPage | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const projectId = currentProject?.id;

  useEffect(() => {
    setPage(null);
    setError('');
    if (!projectId) return;
    let cancelled = false;
    defaultApiClient
      .listProjectFindings(projectId, { state, limit: 100 })
      .then((next) => {
        if (!cancelled) setPage(next);
      })
      .catch(() => {
        if (!cancelled) setError('问题列表读取失败，请刷新后重试');
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, state]);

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
    <Page testId="findings-page" title="问题" width="wide">
      {!currentProject ? (
        <EmptyState icon="folder" title="请先选择或创建项目" />
      ) : (
        <>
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
          {error && (
            <Alert tone="danger" role="alert">
              {error}
            </Alert>
          )}
          {page === null && !error ? (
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
