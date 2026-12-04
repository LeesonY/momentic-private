import React, { useEffect, useMemo, useState } from 'react';
import type {
  CaseRecord,
  Knowledge,
  Report,
  Run,
  SessionRetest,
} from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { readAllPages } from '../../api/pagination.ts';
import { Alert } from '../ui/Alert.tsx';
import { StatusBadge } from '../ui/Badge.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { ErrorCard } from '../ui/ErrorCard.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';
import { ReportExportPanel } from './ReportExportPanel.tsx';
import { useApp } from '../../state/AppContext.tsx';
import { getRegressionProvenanceStatus } from '../../utils/provenance.ts';
import { countFindings, groupFindings } from '../session/findingDedup.ts';
import {
  computeReleaseComparison,
  earlierLink,
  retestOutcomeLabel,
  shouldShowReleaseComparison,
  zentaoBadgeText,
} from '../session/findingLabels.ts';

const cleanupLabels: Record<string, string> = {
  not_required: '无需清理',
  pending: '待清理',
  running: '清理中',
  succeeded: '已清理',
  failed: '清理失败',
  manual_required: '需人工清理',
};

const zentaoReportBadgeClass = (status: string | null | undefined): string => {
  if (status === 'resolved') return 'badge-success';
  if (status === 'closed') return 'badge-neutral';
  return 'badge-info';
};

const retestOutcomeBadgeClass: Record<SessionRetest['outcome'], string> = {
  fixed: 'badge-success',
  recurred: 'badge-danger',
  inconclusive: 'badge-warning',
  pending: 'badge-info',
  not_run: 'badge-neutral',
};

type AssumptionStatus = 'confirmed' | 'corrected' | 'draft';

interface ResolvedAssumption {
  status: AssumptionStatus;
  savedText: string;
  knowledgeId: string;
}

const DRAFT_NEEDS_OWNER_NOTICE = '已存为草稿，需项目所有者在知识库批准';

const assumptionStatusMeta: Record<
  AssumptionStatus,
  { label: string; badgeClass: string }
> = {
  confirmed: { label: '已确认', badgeClass: 'badge-success' },
  corrected: { label: '已纠正', badgeClass: 'badge-info' },
  draft: { label: '草稿待批准', badgeClass: 'badge-warning' },
};

function isForbiddenError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as {
    status?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (candidate.status === 403) return true;
  if (candidate.code === 'FORBIDDEN') return true;
  if (
    typeof candidate.message === 'string' &&
    (candidate.message.includes('FORBIDDEN') ||
      candidate.message.includes('403') ||
      candidate.message.includes('无权'))
  ) {
    return true;
  }
  return false;
}

function sharedBigramCount(a: string, b: string): number {
  const cleanA = a.replace(/\s+/g, '');
  const cleanB = b.replace(/\s+/g, '');
  if (cleanA.length < 2 || cleanB.length < 2) return 0;
  const bigramsA = new Set<string>();
  for (let i = 0; i < cleanA.length - 1; i++) {
    bigramsA.add(cleanA.slice(i, i + 2));
  }
  let shared = 0;
  const seenB = new Set<string>();
  for (let i = 0; i < cleanB.length - 1; i++) {
    const bg = cleanB.slice(i, i + 2);
    if (!seenB.has(bg) && bigramsA.has(bg)) {
      seenB.add(bg);
      shared++;
    }
  }
  return shared;
}

function matchAssumptionsToKnowledge(
  assumptions: string[],
  knowledgeList: Knowledge[],
  runId: string,
  localResolutions: Record<number, ResolvedAssumption>,
): {
  resolved: Map<number, ResolvedAssumption>;
  extraRecords: Knowledge[];
} {
  const resolved = new Map<number, ResolvedAssumption>();
  const claimedIds = new Set<string>();

  for (const [idxStr, entry] of Object.entries(localResolutions)) {
    const idx = Number(idxStr);
    if (idx >= 0 && idx < assumptions.length) {
      resolved.set(idx, entry);
      claimedIds.add(entry.knowledgeId);
    }
  }

  const candidates = knowledgeList.filter(
    (k) => k.origin?.kind === 'assumption' && k.origin?.runId === runId,
  );

  const toStatus = (k: Knowledge, originalText: string): AssumptionStatus => {
    if (!k.approved) return 'draft';
    return k.text.trim() === originalText.trim() ? 'confirmed' : 'corrected';
  };

  // Pass 1: exact trimmed text match.
  for (let i = 0; i < assumptions.length; i++) {
    if (resolved.has(i)) continue;
    const targetText = assumptions[i].trim();
    const match = candidates.find(
      (k) => !claimedIds.has(k.id) && k.text.trim() === targetText,
    );
    if (match) {
      claimedIds.add(match.id);
      resolved.set(i, {
        status: toStatus(match, assumptions[i]),
        savedText: match.text,
        knowledgeId: match.id,
      });
    }
  }

  // Pass 2: title prefix match ('测试假设：' + first 60 chars, truncated to 200).
  for (let i = 0; i < assumptions.length; i++) {
    if (resolved.has(i)) continue;
    const rawTitle = ('测试假设：' + assumptions[i].slice(0, 60)).slice(0, 200);
    const trimmedTitle = (
      '测试假设：' + assumptions[i].trim().slice(0, 60)
    ).slice(0, 200);
    const match = candidates.find(
      (k) =>
        !claimedIds.has(k.id) &&
        (k.title === rawTitle || k.title === trimmedTitle),
    );
    if (match) {
      claimedIds.add(match.id);
      resolved.set(i, {
        status: toStatus(match, assumptions[i]),
        savedText: match.text,
        knowledgeId: match.id,
      });
    }
  }

  // Pass 3: deterministic fallback when user edited both text and first 60 chars.
  const unmatchedIndices: number[] = [];
  for (let i = 0; i < assumptions.length; i++) {
    if (!resolved.has(i)) unmatchedIndices.push(i);
  }
  const unclaimed = candidates.filter((k) => !claimedIds.has(k.id));

  if (unclaimed.length > 0 && unclaimed.length === unmatchedIndices.length) {
    for (let j = 0; j < unclaimed.length; j++) {
      const k = unclaimed[j];
      const idx = unmatchedIndices[j];
      claimedIds.add(k.id);
      resolved.set(idx, {
        status: toStatus(k, assumptions[idx]),
        savedText: k.text,
        knowledgeId: k.id,
      });
    }
  } else if (unclaimed.length > 0 && unmatchedIndices.length > 0) {
    for (const k of unclaimed) {
      let bestIdx = -1;
      let bestScore = 1; // require >= 2 shared bigrams
      for (const idx of unmatchedIndices) {
        if (resolved.has(idx)) continue;
        const score = sharedBigramCount(assumptions[idx], k.text);
        if (score > bestScore) {
          bestScore = score;
          bestIdx = idx;
        }
      }
      if (bestIdx !== -1) {
        claimedIds.add(k.id);
        resolved.set(bestIdx, {
          status: toStatus(k, assumptions[bestIdx]),
          savedText: k.text,
          knowledgeId: k.id,
        });
      }
    }
  }

  const extraRecords = candidates.filter((k) => !claimedIds.has(k.id));
  return { resolved, extraRecords };
}

/** The run report, exports included, as one panel of the session pane. */
export const RunReportPanel: React.FC<{
  cases: CaseRecord[];
  report: Report | null;
  runId: string;
  run?: Run | null;
  onRefreshReport?: () => void;
}> = ({ cases, report, runId, run, onRefreshReport }) => {
  const { currentProject, setRoute } = useApp();
  const projectId =
    report?.run.projectId ?? run?.projectId ?? currentProject?.id ?? null;
  const assumptions = report?.session?.assumptions ?? [];
  const hasAssumptions = assumptions.length > 0;

  const [knowledgeItems, setKnowledgeItems] = useState<Knowledge[]>([]);
  const [knowledgeLoading, setKnowledgeLoading] = useState(false);
  const [localResolutions, setLocalResolutions] = useState<
    Record<number, ResolvedAssumption>
  >({});
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState<string>('');
  const [savingIndex, setSavingIndex] = useState<number | null>(null);
  const [itemNotices, setItemNotices] = useState<Record<number, string>>({});
  const [itemErrors, setItemErrors] = useState<Record<number, string>>({});

  useEffect(() => {
    setKnowledgeItems([]);
    setLocalResolutions({});
    setEditingIndex(null);
    setEditingText('');
    setSavingIndex(null);
    setItemNotices({});
    setItemErrors({});
  }, [runId, projectId]);

  useEffect(() => {
    if (!projectId || !runId || !hasAssumptions) {
      setKnowledgeLoading(false);
      return;
    }
    let cancelled = false;
    setKnowledgeLoading(true);
    readAllPages((query) => defaultApiClient.listKnowledge(projectId, query))
      .then((items) => {
        if (!cancelled) {
          setKnowledgeItems(items);
        }
      })
      .catch((err) => {
        console.warn('Failed to load project knowledge for assumptions:', err);
      })
      .finally(() => {
        if (!cancelled) {
          setKnowledgeLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, runId, hasAssumptions, report?.generatedAt]);

  const { resolved: resolvedAssumptions, extraRecords } = useMemo(
    () =>
      matchAssumptionsToKnowledge(
        assumptions,
        knowledgeItems,
        runId,
        localResolutions,
      ),
    [assumptions, knowledgeItems, runId, localResolutions],
  );

  const submitAssumption = async (
    index: number,
    content: string,
    mode: 'confirm' | 'correct',
  ) => {
    if (!projectId) {
      setItemErrors((prev) => ({
        ...prev,
        [index]: '未能识别所属项目，请刷新后重试',
      }));
      return;
    }
    setSavingIndex(index);
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[index];
      return next;
    });
    setItemNotices((prev) => {
      const next = { ...prev };
      delete next[index];
      return next;
    });

    try {
      const created = await defaultApiClient.createKnowledge(projectId, {
        title: ('测试假设：' + content.slice(0, 60)).slice(0, 200),
        kind: 'rule',
        text: content.slice(0, 20000),
        origin: { kind: 'assumption', runId },
      });

      try {
        const updated = await defaultApiClient.updateKnowledge(created.id, {
          expectedVersion: 1,
          approved: true,
        });
        const status: AssumptionStatus =
          mode === 'correct' ? 'corrected' : 'confirmed';
        setKnowledgeItems((prev) => [
          ...prev.filter((k) => k.id !== updated.id),
          updated,
        ]);
        setLocalResolutions((prev) => ({
          ...prev,
          [index]: {
            status,
            savedText: updated.text,
            knowledgeId: updated.id,
          },
        }));
        if (mode === 'correct') {
          setEditingIndex(null);
          setEditingText('');
        }
      } catch (approveErr) {
        setKnowledgeItems((prev) => [
          ...prev.filter((k) => k.id !== created.id),
          created,
        ]);
        setLocalResolutions((prev) => ({
          ...prev,
          [index]: {
            status: 'draft',
            savedText: created.text,
            knowledgeId: created.id,
          },
        }));
        if (mode === 'correct') {
          setEditingIndex(null);
          setEditingText('');
        }
        if (isForbiddenError(approveErr)) {
          setItemNotices((prev) => ({
            ...prev,
            [index]: DRAFT_NEEDS_OWNER_NOTICE,
          }));
        } else {
          const msg =
            approveErr instanceof Error
              ? approveErr.message
              : '自动批准知识失败';
          setItemErrors((prev) => ({
            ...prev,
            [index]: `已存为草稿，但自动批准失败：${msg}`,
          }));
        }
      }
    } catch (createErr) {
      const msg = isForbiddenError(createErr)
        ? '当前账号无权写入项目知识库'
        : createErr instanceof Error
          ? createErr.message
          : '保存测试假设失败';
      setItemErrors((prev) => ({
        ...prev,
        [index]: msg,
      }));
    } finally {
      setSavingIndex(null);
    }
  };

  const handleStartCorrect = (index: number, item: string) => {
    setEditingIndex(index);
    setEditingText(item);
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[index];
      return next;
    });
  };

  const handleCancelCorrect = (index: number) => {
    setEditingIndex(null);
    setEditingText('');
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[index];
      return next;
    });
  };

  const handleSaveCorrection = (index: number) => {
    const edited = editingText.trim();
    if (!edited) {
      setItemErrors((prev) => ({
        ...prev,
        [index]: '请输入纠正后的规则内容',
      }));
      return;
    }
    void submitAssumption(index, edited, 'correct');
  };
  const isRegressionRun =
    report?.run.executionMode === 'regression' ||
    run?.executionMode === 'regression';
  const completeCases = cases.filter(
    (c) => getRegressionProvenanceStatus(c.definition.regression).isComplete,
  ).length;
  const percent = (value: number | null, empty: string) =>
    value !== null ? `${Math.round(value * 100)}%` : empty;

  return (
    <div className="stack stack-sm" data-testid="tab-content-report">
      <div className="row spread">
        <span className="section-label lqa-flush-label">运行报告</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          data-testid="btn-refresh-report"
          onClick={onRefreshReport}
          disabled={!onRefreshReport}
        >
          <AppIcon name="refresh" size={13} />
          刷新
        </button>
      </div>
      {!report ? (
        <EmptyState
          compact
          icon="file-text"
          title="报告暂不可用"
          description="运行可能尚未形成报告，或报告加载失败。可刷新重试；不要把缺失的报告当作通过。"
        />
      ) : (
        <>
          {report.run.completion === 'partial' && (
            <ErrorCard
              type="partial_report"
              message="该报告因预算用尽或中途停止而只覆盖部分范围，仅代表已完成部分的结论。"
            />
          )}

          <div
            className="lqa-report-mode"
            data-testid="report-execution-mode-card"
          >
            <span>
              执行模式：
              <strong>{isRegressionRun ? '自动化回归' : '冒烟探索'}</strong>
            </span>
            <StatusBadge
              status={isRegressionRun ? 'regression' : 'smoke'}
              size="sm"
            />
          </div>

          {isRegressionRun && (
            <div className="panel" data-testid="report-regression-audit-card">
              <div className="section-label">回归基线来源审计</div>
              <dl className="kv">
                <dt>回归用例</dt>
                <dd>{cases.length}</dd>
                <dt>来源信息完整</dt>
                <dd className="text-success strong">{completeCases}</dd>
                {completeCases < cases.length && (
                  <>
                    <dt>来源不完整</dt>
                    <dd
                      className="text-danger strong"
                      data-testid="report-unverified-cases-count"
                    >
                      {cases.length - completeCases}
                    </dd>
                  </>
                )}
              </dl>
              <p className="field-hint lqa-panel-note">
                来源审计只反映基线元数据是否完整；「未验证」与运行判定相互独立，不影响已有用例的结论。
              </p>
            </div>
          )}

          {report.session?.summary && (
            <div className="lqa-item-card" data-testid="report-session-summary">
              <div className="section-label">主 AI 总结</div>
              <p>{report.session.summary}</p>
            </div>
          )}
          <div className="stat-grid lqa-report-stats">
            {[
              ['计划用例', report.summary.planned, ''],
              ['已尝试', report.summary.attempted, ''],
              ['已判定', report.summary.evaluated, ''],
              ['已通过', report.summary.passed, 'text-success'],
              ['发现缺陷', report.summary.issueFound, 'text-danger'],
              ['受阻', report.summary.blocked, 'text-warning'],
              ['不确定', report.summary.inconclusive, ''],
              ['未执行', report.summary.notRun, ''],
            ].map(([label, value, tone]) => (
              <div className="stat" key={label as string}>
                <div className="stat-label">{label}</div>
                <div className={`stat-value ${tone}`}>{value}</div>
              </div>
            ))}
            <div className="stat">
              <div className="stat-label">通过率</div>
              <div className="stat-value">
                {percent(report.summary.passRate, '无判定')}
              </div>
            </div>
            <div className="stat">
              <div className="stat-label">尝试率</div>
              <div className="stat-value">
                {percent(report.summary.attemptRate, '暂无')}
              </div>
            </div>
          </div>

          <div
            className="panel stack stack-sm"
            data-testid="report-evidence-summary"
          >
            <dl className="kv">
              <dt>缺陷</dt>
              <dd data-testid="report-finding-count">
                {countFindings(report.findings)}
              </dd>
              <dt>复现</dt>
              <dd>{report.reproductions.length}</dd>
              <dt>证据</dt>
              <dd>{report.artifacts.length}</dd>
              <dt>清理状态</dt>
              <dd title={report.cleanupStatus}>
                {cleanupLabels[report.cleanupStatus] ?? report.cleanupStatus}
              </dd>
            </dl>
            {report.coverageGaps.length > 0 && (
              <div>
                <div className="section-label">覆盖缺口</div>
                <ul className="lqa-bullets">
                  {report.coverageGaps.map((gap, i) => (
                    <li key={i}>{gap}</li>
                  ))}
                </ul>
              </div>
            )}
            {(report.session?.assumptions?.length ?? 0) > 0 && (
              <div className="stack stack-sm" data-testid="report-assumptions">
                <div className="section-label lqa-flush-label">
                  测试假设（请核对）
                </div>
                <div className="lqa-card-list">
                  {report.session!.assumptions!.map((item, i) => {
                    const resolved = resolvedAssumptions.get(i);
                    const isEditing = editingIndex === i && !resolved;
                    const isSaving = savingIndex === i;
                    const notice = itemNotices[i];
                    const errorMsg = itemErrors[i];
                    const statusMeta = resolved
                      ? assumptionStatusMeta[resolved.status]
                      : null;

                    return (
                      <div
                        className="lqa-item-card stack stack-sm"
                        key={i}
                        data-testid={`report-assumption-item-${i}`}
                      >
                        <div className="row row-top spread">
                          <span className="text-sm grow">{item}</span>
                          {statusMeta ? (
                            <span
                              className={`badge ${statusMeta.badgeClass}`}
                              data-testid={`assumption-status-${i}`}
                            >
                              {statusMeta.label}
                            </span>
                          ) : (
                            !isEditing && (
                              <div className="btn-group nowrap">
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={
                                    !projectId ||
                                    knowledgeLoading ||
                                    savingIndex !== null
                                  }
                                  onClick={() =>
                                    void submitAssumption(i, item, 'confirm')
                                  }
                                  data-testid={`btn-confirm-assumption-${i}`}
                                >
                                  {isSaving ? '处理中...' : '确认'}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  disabled={
                                    !projectId ||
                                    knowledgeLoading ||
                                    savingIndex !== null
                                  }
                                  onClick={() => handleStartCorrect(i, item)}
                                  data-testid={`btn-correct-assumption-${i}`}
                                >
                                  纠正
                                </button>
                              </div>
                            )
                          )}
                        </div>

                        {resolved &&
                          resolved.savedText.trim() !== item.trim() && (
                            <div
                              className="subtle text-xs"
                              data-testid={`assumption-corrected-text-${i}`}
                            >
                              纠正后：{resolved.savedText}
                            </div>
                          )}

                        {isEditing && (
                          <div
                            className="stack stack-sm"
                            data-testid={`assumption-editor-${i}`}
                          >
                            <textarea
                              className="form-textarea"
                              rows={3}
                              value={editingText}
                              onChange={(e) => setEditingText(e.target.value)}
                              disabled={isSaving}
                              aria-label="纠正测试假设"
                              data-testid={`textarea-correct-assumption-${i}`}
                            />
                            <div className="row spread">
                              <span className="subtle text-xs">
                                保存后将作为规则写入项目知识库
                              </span>
                              <div className="btn-group">
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  disabled={isSaving}
                                  onClick={() => handleCancelCorrect(i)}
                                  data-testid={`btn-cancel-assumption-${i}`}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={isSaving}
                                  onClick={() => handleSaveCorrection(i)}
                                  data-testid={`btn-save-assumption-${i}`}
                                >
                                  {isSaving ? '保存中...' : '保存'}
                                </button>
                              </div>
                            </div>
                          </div>
                        )}

                        {notice && (
                          <Alert tone="info" testId={`assumption-notice-${i}`}>
                            {notice}
                          </Alert>
                        )}

                        {errorMsg && (
                          <Alert
                            tone="danger"
                            role="alert"
                            testId={`assumption-error-${i}`}
                          >
                            {errorMsg}
                          </Alert>
                        )}
                      </div>
                    );
                  })}
                </div>
                {extraRecords.length > 0 && (
                  <p className="field-hint">
                    本运行另有 {extraRecords.length}{' '}
                    条已改写的假设沉淀在知识库中（
                    <button
                      type="button"
                      className="btn btn-link text-xs"
                      onClick={() => setRoute('knowledge')}
                    >
                      前往知识库查看
                    </button>
                    ）。
                  </p>
                )}
              </div>
            )}
            {report.warnings.length > 0 && (
              <div>
                <div className="section-label">运行警告</div>
                <ul className="lqa-bullets">
                  {report.warnings.map((warning, i) => (
                    <li key={i}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {shouldShowReleaseComparison(
            report.findings,
            report.session?.retests,
          ) &&
            (() => {
              const cmp = computeReleaseComparison(
                report.findings,
                report.session?.retests,
              );
              const retests = report.session?.retests ?? [];
              return (
                <div
                  className="panel stack stack-sm"
                  data-testid="report-release-comparison"
                >
                  <div className="section-label lqa-flush-label">
                    与之前版本对比
                  </div>
                  <div className="stat-grid lqa-report-stats">
                    {(
                      [
                        [
                          '新问题',
                          cmp.newIssues,
                          cmp.newIssues > 0 ? 'text-danger' : '',
                          'new-issues',
                        ],
                        [
                          '老问题仍在',
                          cmp.knownIssues,
                          cmp.knownIssues > 0 ? 'text-warning' : '',
                          'known-issues',
                        ],
                        [
                          '已修复又出现',
                          cmp.recurredIssues,
                          cmp.recurredIssues > 0 ? 'text-danger' : '',
                          'recurred-issues',
                        ],
                        [
                          '复测确认已修复',
                          cmp.retestFixed,
                          cmp.retestFixed > 0 ? 'text-success' : '',
                          'retest-fixed',
                        ],
                        [
                          '复测没有结论',
                          cmp.retestInconclusive,
                          '',
                          'retest-inconclusive',
                        ],
                        ['本次没复测', cmp.retestNotRun, '', 'retest-not-run'],
                      ] as const
                    ).map(([label, value, tone, slug]) => (
                      <div
                        className="stat"
                        key={slug}
                        data-testid={`report-comparison-${slug}`}
                      >
                        <div className="stat-label">{label}</div>
                        <div className={`stat-value ${tone}`}>{value}</div>
                      </div>
                    ))}
                  </div>
                  {retests.length > 0 && (
                    <div
                      className="stack stack-sm"
                      data-testid="report-retest-list"
                    >
                      <div className="section-label lqa-flush-label">
                        历史问题复测（{retests.length}）
                      </div>
                      <div className="lqa-card-list">
                        {retests.map((r, idx) => (
                          <div
                            className="lqa-item-card"
                            key={`${r.findingId}-${r.caseId ?? idx}`}
                            data-testid={`report-retest-${r.findingId}`}
                          >
                            <div className="row spread">
                              <button
                                type="button"
                                className="btn btn-link text-sm truncate"
                                onClick={() =>
                                  setRoute('finding-detail', {
                                    findingId: r.findingId,
                                    runId,
                                  })
                                }
                                data-testid={`btn-retest-earlier-${r.findingId}`}
                              >
                                {r.title}
                              </button>
                              <div className="row nowrap">
                                {r.outcome === 'recurred' &&
                                  r.recurrenceFindingId && (
                                    <button
                                      type="button"
                                      className="btn btn-link text-xs"
                                      onClick={() =>
                                        setRoute('finding-detail', {
                                          findingId: r.recurrenceFindingId!,
                                          runId,
                                        })
                                      }
                                      data-testid={`btn-retest-recurrence-${r.findingId}`}
                                    >
                                      查看本次问题
                                    </button>
                                  )}
                                <span
                                  className={`badge ${retestOutcomeBadgeClass[r.outcome]} badge-sm`}
                                  data-testid={`retest-outcome-${r.findingId}`}
                                >
                                  {retestOutcomeLabel[r.outcome]}
                                </span>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

          {report.findings.length > 0 && (
            <div data-testid="report-findings">
              <div className="section-label">缺陷明细</div>
              <div className="lqa-link-list">
                {groupFindings(report.findings).map((group) => (
                  <div className="lqa-link-group" key={group.finding.id}>
                    <button
                      type="button"
                      className="lqa-link-row"
                      data-testid={`report-finding-${group.finding.id}`}
                      onClick={() =>
                        setRoute('finding-detail', {
                          findingId: group.finding.id,
                          runId,
                        })
                      }
                    >
                      <span className="truncate">
                        {group.finding.title}
                        {group.orphan && (
                          <span className="badge badge-neutral badge-sm">
                            重复
                          </span>
                        )}
                        {earlierLink(group.finding) && (
                          <span
                            className="badge badge-info badge-sm"
                            title="之前的运行报告过同一个问题"
                            data-testid={`report-finding-earlier-${group.finding.id}`}
                          >
                            {earlierLink(group.finding)!.label}
                          </span>
                        )}
                        {group.finding.externalIssue && (
                          <>
                            {' '}
                            <span
                              className={`badge ${zentaoReportBadgeClass(group.finding.externalIssue.status)} badge-sm`}
                              data-testid={`report-finding-zentao-${group.finding.id}`}
                            >
                              {zentaoBadgeText(group.finding.externalIssue)}
                            </span>
                          </>
                        )}
                      </span>
                      <span className="row nowrap">
                        <span className="subtle text-xs">
                          证据 {group.finding.evidenceRefs.length} 条
                        </span>
                        <StatusBadge status={group.finding.status} size="sm" />
                      </span>
                    </button>
                    {group.merged.length > 0 && (
                      <p
                        className="subtle text-xs lqa-link-note"
                        data-testid={`report-finding-merged-${group.finding.id}`}
                      >
                        另有 {group.merged.length} 条重复报告已合并：
                        {group.merged
                          .map((merged) =>
                            merged.externalIssue
                              ? `${merged.title}（${zentaoBadgeText(merged.externalIssue)}）`
                              : merged.title,
                          )
                          .join('；')}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div data-testid="report-case-results">
            <div className="section-label">
              用例判定（{report.cases.length}）
            </div>
            <div className="lqa-link-list">
              {report.cases.map((item) => (
                <button
                  key={item.definition.id}
                  type="button"
                  className="lqa-link-row"
                  data-testid={`report-case-${item.definition.id}`}
                  onClick={() =>
                    setRoute('case-detail', {
                      caseId: item.definition.id,
                      runId,
                    })
                  }
                >
                  <span className="truncate">{item.definition.title}</span>
                  {item.verdict ? (
                    <StatusBadge status={item.verdict.status} size="sm" />
                  ) : (
                    <StatusBadge
                      status={item.outcome}
                      label="未形成判定"
                      size="sm"
                    />
                  )}
                </button>
              ))}
            </div>
          </div>
          <ReportExportPanel runId={runId} />
        </>
      )}
    </div>
  );
};
