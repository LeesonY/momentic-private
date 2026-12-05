import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../state/AppContext.tsx';
import { defaultApiClient } from '../api/index.ts';
import type { Finding, ZentaoBugPreview } from '@localqa/contracts';
import { Page } from '../components/layout/Page.tsx';
import { StatusBadge } from '../components/ui/Badge.tsx';
import { Section } from '../components/ui/Section.tsx';
import { AppIcon } from '../components/ui/AppIcon.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { Alert } from '../components/ui/Alert.tsx';
import { FindingEvidencePanel } from '../components/workbench/FindingEvidencePanel.tsx';
import { RecordingPlayer } from '../components/recording/RecordingPlayer.tsx';
import { useTaskRecording } from '../components/recording/useTaskRecording.ts';
import { TriageModal } from '../components/workbench/TriageModal.tsx';
import { ZentaoBugModal } from '../components/findings/ZentaoBugModal.tsx';
import {
  FindingRetestNotice,
  FindingRetestsSection,
  useFindingRetest,
} from '../components/findings/FindingRetestsSection.tsx';
import {
  findingDuplicateOf,
  isDuplicateFinding,
} from '../components/session/findingDedup.ts';
import {
  earlierLink,
  triageLabel,
  zentaoStatusLabel,
} from '../components/session/findingLabels.ts';

/** Older findings carry no reproduction recording (`Finding.recording`). */
const recordingOf = (finding: Finding) =>
  finding.recording && typeof finding.recording.taskId === 'string'
    ? finding.recording
    : null;

// PostgreSQL UUIDs are case-insensitive; opaque demo IDs are not.
const canonicalFindingId = (id: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? id.toLowerCase()
    : id;

export const FindingDetailPage: React.FC = () => {
  const { routeParams, setRoute } = useApp();
  const findingId = canonicalFindingId(
    routeParams.findingId || 'find_mock_01_calc_error',
  );
  const runId = routeParams.runId || 'run_mock_001_completed';

  const [loadedFinding, setFinding] = useState<Finding | null>(null);
  // Navigation renders before the load effect clears the previous finding.
  const finding =
    loadedFinding && canonicalFindingId(loadedFinding.id) === findingId
      ? loadedFinding
      : null;
  const recording = finding ? recordingOf(finding) : null;
  // Repro recorder only exists for a confirmed reproduction; a static defect
  // keeps its screenshots and never pretends to have a replay.
  const replay = useTaskRecording(
    recording?.taskId ?? null,
    Boolean(recording) && finding?.kind === 'functional',
    runId,
  );
  const [retainedTarget, setRetainedTarget] = useState<Finding | null>(null);
  const [earlier, setEarlier] = useState<Finding | null>(null);
  const [loading, setLoading] = useState(true);
  const [isTriageOpen, setIsTriageOpen] = useState(false);
  const [zentaoPreview, setZentaoPreview] = useState<ZentaoBugPreview | null>(
    null,
  );
  const [zentaoDraftLoading, setZentaoDraftLoading] = useState(false);
  const [zentaoDraftError, setZentaoDraftError] = useState<string | null>(null);
  const [zentaoNeedsConfig, setZentaoNeedsConfig] = useState(false);

  const mountedRef = useRef(true);
  const activeRouteFindingIdRef = useRef(findingId);
  activeRouteFindingIdRef.current = findingId;
  const currentFindingRef = useRef<Finding | null>(null);
  currentFindingRef.current = finding;
  const findingLoadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      findingLoadSeqRef.current += 1;
    };
  }, []);

  const loadLinkedFindings = useCallback(
    async (f: Finding, isCurrent: () => boolean) => {
      // The earlier run's finding this one repeats, for the banner link.
      const earlierInfo = earlierLink(f);
      if (earlierInfo) {
        const original = await defaultApiClient
          .getFinding(earlierInfo.findingId)
          .catch(() => null);
        if (isCurrent()) {
          setEarlier(original?.id === earlierInfo.findingId ? original : null);
        }
      } else if (isCurrent()) {
        setEarlier(null);
      }

      // Newer backends point a merged finding at the retained one; load
      // it for the banner link when it is a different record.
      const targetId = findingDuplicateOf(f);
      if (targetId && targetId !== f.id) {
        const target = await defaultApiClient
          .getFinding(targetId)
          .catch(() => null);
        if (isCurrent()) {
          setRetainedTarget(target?.id === targetId ? target : null);
        }
      } else if (isCurrent()) {
        setRetainedTarget(null);
      }
    },
    [],
  );

  const refreshFindingSilently = useCallback(
    async (targetId: string) => {
      const routeSnapshot = activeRouteFindingIdRef.current;
      const isCurrent = () =>
        mountedRef.current &&
        activeRouteFindingIdRef.current === routeSnapshot &&
        activeRouteFindingIdRef.current === canonicalFindingId(targetId);
      try {
        const refreshed = await defaultApiClient.getFinding(targetId);
        if (!isCurrent()) return;
        const latest = currentFindingRef.current;
        if (
          latest &&
          (latest.id !== targetId || refreshed.version < latest.version)
        ) {
          return;
        }
        setFinding((prev) => {
          if (
            prev &&
            (prev.id !== targetId || refreshed.version < prev.version)
          ) {
            return prev;
          }
          currentFindingRef.current = refreshed;
          return refreshed;
        });
        await loadLinkedFindings(refreshed, isCurrent);
      } catch {
        // Keep current finding visible on transient background refresh error
      }
    },
    [loadLinkedFindings],
  );

  const handleRetestSettled = useCallback(() => {
    const currentId =
      currentFindingRef.current?.id ?? activeRouteFindingIdRef.current;
    if (currentId) {
      void refreshFindingSilently(currentId);
    }
  }, [refreshFindingSilently]);

  const {
    retesting,
    retestNoticeRun,
    retestError,
    retests,
    loadingRetests,
    retestsError,
    triggerRetest,
    refreshRetests,
  } = useFindingRetest(finding?.id ?? null, {
    onRetestSettled: handleRetestSettled,
  });

  useEffect(() => {
    const seq = ++findingLoadSeqRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      activeRouteFindingIdRef.current === findingId &&
      findingLoadSeqRef.current === seq;

    async function load() {
      setLoading(true);
      currentFindingRef.current = null;
      setFinding(null);
      setRetainedTarget(null);
      setEarlier(null);
      setZentaoPreview(null);
      setZentaoDraftLoading(false);
      setZentaoDraftError(null);
      setZentaoNeedsConfig(false);
      try {
        const f = await defaultApiClient.getFinding(findingId);
        if (!isCurrent()) return;
        currentFindingRef.current = f;
        setFinding(f);
        await loadLinkedFindings(f, isCurrent);
      } catch (err) {
        if (isCurrent()) {
          console.warn('Failed to load finding:', err);
        }
      } finally {
        if (isCurrent()) {
          setLoading(false);
        }
      }
    }
    void load();
  }, [findingId, loadLinkedFindings]);

  const back =
    routeParams.from === 'findings'
      ? {
          label: '返回问题列表',
          onClick: () => setRoute('findings'),
          testId: 'btn-back-findings',
        }
      : {
          label: `返回运行工作台`,
          onClick: () => setRoute('workbench', { runId }),
          testId: 'btn-back-workbench',
        };
  const link = finding ? earlierLink(finding) : null;

  const handleOpenZentaoDraft = async () => {
    if (!finding || zentaoDraftLoading) return;
    setZentaoDraftLoading(true);
    setZentaoDraftError(null);
    setZentaoNeedsConfig(false);
    try {
      const preview = await defaultApiClient.draftZentaoBug(finding.id);
      setZentaoPreview(preview);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      const code = (err as { code?: string } | null)?.code;
      const message =
        err instanceof Error && err.message
          ? err.message
          : '生成禅道提交草稿失败';

      let alreadySubmitted = false;
      if (status === 409 || message.includes('已经提交')) {
        const refreshed = await defaultApiClient
          .getFinding(finding.id)
          .catch(() => null);
        if (
          refreshed &&
          mountedRef.current &&
          activeRouteFindingIdRef.current === canonicalFindingId(finding.id)
        ) {
          setFinding((prev) => {
            if (
              prev &&
              (prev.id !== finding.id || refreshed.version < prev.version)
            ) {
              return prev;
            }
            currentFindingRef.current = refreshed;
            return refreshed;
          });
          if (refreshed.externalIssue) {
            alreadySubmitted = true;
          }
        }
      }

      const isNotEnabled =
        !alreadySubmitted &&
        (status === 409 ||
          code === 'VALIDATION_ERROR' ||
          message.includes('启用禅道') ||
          message.includes('未启用'));

      setZentaoDraftError(message);
      setZentaoNeedsConfig(isNotEnabled);
    } finally {
      setZentaoDraftLoading(false);
    }
  };

  const handleZentaoSubmitted = async (updated: Finding) => {
    currentFindingRef.current = updated;
    setFinding(updated);
    setZentaoPreview(null);
    setZentaoDraftError(null);
    setZentaoNeedsConfig(false);
    const refreshed = await defaultApiClient
      .getFinding(updated.id)
      .catch(() => null);
    if (
      refreshed &&
      mountedRef.current &&
      activeRouteFindingIdRef.current === canonicalFindingId(updated.id)
    ) {
      setFinding((prev) => {
        if (
          prev &&
          (prev.id !== updated.id || refreshed.version < prev.version)
        ) {
          return prev;
        }
        currentFindingRef.current = refreshed;
        return refreshed;
      });
    }
  };

  if (loading) {
    return (
      <Page back={back}>
        <div className="lqa-session-loading is-inline">正在加载缺陷详情...</div>
      </Page>
    );
  }

  if (!finding) {
    return (
      <Page back={back}>
        <EmptyState icon="bug" title="未找到指定的缺陷记录" />
      </Page>
    );
  }

  return (
    <Page
      testId="finding-detail-page"
      back={back}
      eyebrow={
        <>
          <AppIcon name="bug" size={14} /> 缺陷 · <code>{finding.id}</code>
        </>
      }
      title={finding.title}
      actions={
        <>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void triggerRetest()}
            disabled={retesting}
            data-testid="btn-retest-finding"
          >
            <AppIcon name="rotate-cw" size={14} />
            {retesting ? '重测中…' : '重测'}
          </button>
          {!finding.externalIssue && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void handleOpenZentaoDraft()}
              disabled={zentaoDraftLoading}
              data-testid="btn-draft-zentao"
            >
              <AppIcon name="send" size={14} />
              {zentaoDraftLoading ? '提到禅道（准备中…）' : '提到禅道'}
            </button>
          )}
          <button
            className="btn btn-primary"
            onClick={() => setIsTriageOpen(true)}
            data-testid="btn-open-triage"
          >
            <AppIcon name="flag" size={14} />
            人工审查决议
          </button>
        </>
      }
    >
      <div className="row row-wrap lqa-finding-badges">
        <StatusBadge status={finding.status} />
        <span className="badge badge-neutral">
          {finding.kind === 'functional' ? '功能缺陷' : '静态缺陷'}
        </span>
        <span className="badge badge-info">
          审查状态 {triageLabel[finding.triageDisposition]}
        </span>
        {finding.externalIssue && (
          <>
            <a
              href={finding.externalIssue.url}
              target="_blank"
              rel="noopener noreferrer"
              className="badge badge-primary"
              data-testid="zentao-issue-link"
            >
              禅道 Bug #{finding.externalIssue.id}
              <AppIcon name="external-link" size={12} />
            </a>
            {zentaoStatusLabel(finding.externalIssue.status) && (
              <span
                className={`badge ${
                  finding.externalIssue.status === 'resolved' ||
                  finding.externalIssue.status === 'closed'
                    ? 'badge-success'
                    : 'badge-warning'
                }`}
                data-testid="zentao-issue-status"
              >
                {zentaoStatusLabel(finding.externalIssue.status)}
              </span>
            )}
          </>
        )}
        {link && (
          <span
            className="badge badge-info"
            data-testid="badge-finding-earlier"
          >
            {link.label}
          </span>
        )}
        {isDuplicateFinding(finding) && (
          <span
            className="badge badge-neutral"
            data-testid="badge-finding-duplicate"
          >
            已合并的重复报告
          </span>
        )}
        <span className="subtle text-xs">所属运行 {runId}</span>
      </div>

      <FindingRetestNotice
        retestNoticeRun={retestNoticeRun}
        retestError={retestError}
        retests={retests}
      />

      {zentaoDraftError && (
        <Alert
          tone={zentaoNeedsConfig ? 'warning' : 'danger'}
          role="alert"
          testId="zentao-draft-error"
          action={
            zentaoNeedsConfig ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setRoute('environments')}
                data-testid="btn-go-zentao-settings"
              >
                前往「环境与认证」配置
                <AppIcon name="arrow-right" size={12} />
              </button>
            ) : undefined
          }
        >
          {zentaoDraftError}
          {zentaoNeedsConfig ? ' 请前往「环境与认证」页面启用并配置禅道。' : ''}
        </Alert>
      )}

      {finding.externalIssue?.attachmentErrors &&
        finding.externalIssue.attachmentErrors.length > 0 && (
          <Alert
            tone="warning"
            title="部分附件或字段未同步到禅道"
            testId="zentao-attachment-errors"
          >
            <ul className="lqa-bullets">
              {finding.externalIssue.attachmentErrors.map((errText, idx) => (
                <li key={idx}>{errText}</li>
              ))}
            </ul>
          </Alert>
        )}

      {isDuplicateFinding(finding) && (
        <Alert tone="info" testId="finding-duplicate-banner">
          这条报告与
          {retainedTarget ? (
            <>
              {' '}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setRoute('finding-detail', {
                    findingId: retainedTarget.id,
                    runId,
                  })
                }
                data-testid="btn-open-retained-finding"
              >
                {retainedTarget.title}
                <AppIcon name="arrow-right" size={12} />
              </button>{' '}
            </>
          ) : (
            ' 另一条报告 '
          )}
          是同一个问题，已合并；后续统计与列表都以保留的那条为准。
        </Alert>
      )}

      {link && (
        <Alert tone="info" testId="finding-earlier-banner">
          {link.kind === 'recurrence'
            ? '之前的运行报告过同一个问题，当时已关闭或无法复现，这次又出现了，请重新审核：'
            : '之前的运行已经报告过同一个问题，这是它再次出现：'}
          {earlier ? (
            <>
              {' '}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setRoute('finding-detail', {
                    findingId: earlier.id,
                    runId: earlier.runId,
                  })
                }
                data-testid="btn-open-earlier-finding"
              >
                {earlier.title}（{triageLabel[earlier.triageDisposition]}）
                <AppIcon name="arrow-right" size={12} />
              </button>
            </>
          ) : (
            <code> {link.findingId}</code>
          )}
        </Alert>
      )}

      <div className="grid-2 lqa-compare">
        <div className="lqa-compare-box is-expected">
          <div className="lqa-compare-label">
            <AppIcon name="check-circle" size={15} />
            预期行为与依据
          </div>
          <p>{finding.expected}</p>
        </div>
        <div className="lqa-compare-box is-actual">
          <div className="lqa-compare-label">
            <AppIcon name="x-circle" size={15} />
            实际呈现
          </div>
          <p>{finding.actual}</p>
        </div>
      </div>

      <Section
        icon="list"
        title="复现步骤"
        description="由独立的 Reproducer 在全新、干净的浏览器上下文中验证。"
        actions={
          <span className="row row-wrap lqa-finding-links">
            {finding.caseIds[0] && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setRoute('case-detail', {
                    caseId: finding.caseIds[0]!,
                    runId,
                  })
                }
                data-testid="btn-finding-case"
              >
                发现于
                <AppIcon name="arrow-right" size={12} />
              </button>
            )}
            {recording && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setRoute('workbench', {
                    runId,
                    tab: 'screen',
                    taskId: recording.taskId,
                  })
                }
                data-testid="btn-finding-reproducer"
              >
                复现代理
                <AppIcon name="arrow-right" size={12} />
              </button>
            )}
          </span>
        }
      >
        <ol className="lqa-steps" data-testid="repro-steps-list">
          {finding.reproSteps.map((step, idx) => (
            <li key={idx}>{step.replace(/^\s*\d+\s*[.、)）]\s*/, '')}</li>
          ))}
        </ol>
      </Section>

      {recording && finding.kind === 'functional' && (
        <Section
          icon="play"
          title="复现"
          description="复现代理在干净浏览器里重新跑出的那一段，可拖动、逐条复现步骤跳转。"
          testId="finding-reproduction"
        >
          {replay.loading && (
            <p
              className="field-hint"
              data-testid="finding-reproduction-loading"
            >
              正在读取复现录像…
            </p>
          )}
          {!replay.loading && replay.error && (
            <Alert tone="danger" testId="finding-reproduction-error">
              {replay.error}
            </Alert>
          )}
          {!replay.loading && replay.playable && replay.recording && (
            <RecordingPlayer
              heading="复现"
              testId="finding-recording-player"
              recording={replay.recording}
              events={replay.payload?.events ?? []}
              consoleLines={replay.payload?.consoleLines ?? []}
              networkLines={replay.payload?.networkLines ?? []}
              warnings={replay.warnings}
              stepsError={replay.stepsError}
              stepsTruncated={replay.stepsTruncated}
              steps={replay.steps}
              window={{
                startAt: recording.startedAt,
                endAt: recording.endedAt,
              }}
              reproSteps={finding.reproSteps}
              reproMarks={recording.steps}
              onOpenFullRecording={() =>
                setRoute('workbench', {
                  runId,
                  tab: 'screen',
                  taskId: recording.taskId,
                })
              }
            />
          )}
          {!replay.loading &&
            !replay.error &&
            !replay.playable &&
            replay.recording && (
              <Alert tone="info" testId="finding-reproduction-missing">
                {replay.recording.status === 'recording'
                  ? '复现代理还在录制中，任务结束后可以回放。'
                  : (replay.recording.error ??
                    '这个复现任务没有可回放的录像，请看下面的关联证据。')}
              </Alert>
            )}
          {!replay.loading && !replay.error && !replay.recording && (
            <Alert tone="info" testId="finding-reproduction-missing">
              这个复现任务没有可回放的录像，请看下面的关联证据。
            </Alert>
          )}
        </Section>
      )}

      <FindingRetestsSection
        findingId={finding.id}
        sourceRunId={finding.runId}
        items={retests}
        loading={loadingRetests}
        error={retestsError}
        onRefresh={() => void refreshRetests()}
        onRetest={triggerRetest}
        retesting={retesting}
      />

      <FindingEvidencePanel finding={finding} />

      <TriageModal
        finding={finding}
        isOpen={isTriageOpen}
        onClose={() => setIsTriageOpen(false)}
        onSuccess={(updated) => {
          currentFindingRef.current = updated;
          setFinding(updated);
        }}
      />

      {zentaoPreview && (
        <ZentaoBugModal
          findingId={finding.id}
          preview={zentaoPreview}
          onClose={() => setZentaoPreview(null)}
          onSubmitted={(updated) => void handleZentaoSubmitted(updated)}
        />
      )}
    </Page>
  );
};
