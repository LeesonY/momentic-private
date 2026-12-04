import {
  getValidator,
  type ContractName,
  type Finding,
} from '@localqa/contracts';
import {
  INVALID_PLAN_STREAK_LIMIT,
  type SessionContext,
} from './session-agent.js';
import { CASE_RETRY_LIMIT } from './session-retries.js';
import { sessionEntryUrl } from './session-planning.js';

/** Only reachable contract definitions, so planning does not send the entire API schema. */
export function sessionOutputSchema(
  name: 'SessionDecision' | 'SessionConclusion',
): Record<string, unknown> {
  const definition = (key: string) => getValidator(key as ContractName).schema;
  const selected: Record<string, unknown> = {};
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (
        key === '$ref' &&
        typeof child === 'string' &&
        child.startsWith('#/$defs/')
      ) {
        const dependency = child.slice('#/$defs/'.length);
        if (!(dependency in selected)) {
          selected[dependency] = definition(dependency);
          visit(selected[dependency]);
        }
      } else visit(child);
    }
  };
  visit(definition(name));
  return { ...(definition(name) as Record<string, unknown>), $defs: selected };
}

/** Text that reports an outcome: kept ahead of ordinary page copy. */
const FEEDBACK_ROLES = new Set([
  'alert',
  'status',
  'log',
  'alertdialog',
  'dialog',
]);

/** Controls a case can act on; the planner must see these first. */
const ACTIONABLE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'password',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'menuitem',
  'tab',
  'spinbutton',
  'slider',
  'textarea',
  'select',
]);

/**
 * The nodes of a page worth planning against, in page order: controls first,
 * then nodes with visible text; wrappers with no text are dropped. Only the
 * first nodes in page order used to be kept, so a page whose header and
 * layout came first hid every button from the planner.
 */
export function planningNodes<
  T extends {
    role: string;
    name: string;
    text: string;
    inputType?: string;
    relatedNodeId?: string;
    invalid?: boolean;
  },
>(nodes: readonly T[], limit: number): T[] {
  // 0 controls (an <input> may carry its type as role); 1 feedback a case
  // checks (alerts, status, field messages); 2 other visible text; 3 empty
  // wrappers, dropped (a test id or synthetic name is not text).
  const rank = (node: T) =>
    ACTIONABLE_ROLES.has(node.role) || node.inputType !== undefined
      ? 0
      : !node.text.trim()
        ? 3
        : FEEDBACK_ROLES.has(node.role) || node.relatedNodeId || node.invalid
          ? 1
          : 2;
  const keep = new Set(
    nodes
      .map((node, index) => ({ node, index, rank: rank(node) }))
      .filter((entry) => entry.rank < 3)
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .slice(0, limit)
      .map((entry) => entry.index),
  );
  return nodes.filter((_, index) => keep.has(index));
}

/** Safe, schema-path-only account of why the previous round was rejected. */
function rejectedPlanNotice(
  context: SessionContext,
): Record<string, unknown> | null {
  const streak = context.session.invalidPlanStreak ?? 0;
  const failure = context.session.lastPlanFailure ?? null;
  if (streak <= 0 || !failure) return null;
  if (failure.reasonCode === 'EMPTY_DISPATCH')
    return {
      attempt: streak,
      limit: INVALID_PLAN_STREAK_LIMIT,
      reasonCode: failure.reasonCode,
      schemaErrors: [],
      instruction:
        '上一轮 action=dispatch，但 cases、exploreTargets、signedOutExploreTargets 和 retryCaseIds 都是空的（或全部被平台按重复、上限规则去掉，原因见 sessionState.coverageGaps），没有派出任何任务。上一轮 rationale 里打算补测的内容，如果还需要测，请写成 cases（或先用 exploreTargets / signedOutExploreTargets 探索）；确实不再需要测试时用 action=finish。再次空派工将直接收尾。',
    };
  const reason = failure.providerStatus
    ? `上一轮规划请求被模型服务拒绝（HTTP ${failure.providerStatus}），没有得到输出，不是你的输出有误。`
    : failure.reasonCode === 'MODEL_OUTPUT_TRUNCATED'
      ? '上一轮结构化输出被截断，没有通过格式校验。'
      : failure.reasonCode === 'TARGET_NOT_ALLOWED'
        ? '上一轮方案引用了未授权地址，没有通过服务端校验。'
        : '上一轮输出未通过格式校验（缺少必填字段、字段类型不符，或包含 schema 未定义的字段）。';
  const where = failure.schemaErrors.length
    ? `问题位置（schema 路径:关键词:属性名）：${failure.schemaErrors.join('；')}。`
    : '';
  return {
    attempt: streak,
    limit: INVALID_PLAN_STREAK_LIMIT,
    reasonCode: failure.reasonCode,
    schemaErrors: failure.schemaErrors,
    instruction: `${reason}${where}请严格按 outputSchema 输出 SessionDecision：只输出 JSON，不要包含 schema 未定义的字段（例如 cases[] 里不要出现 id、report、retryCount），必填字段必须齐全。不要用 action=ask 向用户索要上一轮的输出原文或询问格式问题——用户看不到也无法回答，会话会因此挂起；直接重新输出一份合规的 SessionDecision。这是连续第 ${streak} 次不合格，达到 ${INVALID_PLAN_STREAK_LIMIT} 次将停止规划并收尾。`,
  };
}

/** Keep identities, latest results, retry fences and finding review fields even
 * when long narrative context is trimmed. Summaries retain only unique findings. */
export function sessionModelContext(
  context: SessionContext,
  purpose: 'plan' | 'summarize' = 'plan',
): Record<string, unknown> {
  const brief = context.session.objective;
  const findings = context.findings.filter(
    (finding) =>
      purpose !== 'summarize' || finding.triageDisposition !== 'duplicate',
  );
  const caseContext = (c: SessionContext['cases'][number], compact = 0) => {
    const navigation = c.definition.outline[0]?.startsWith('Navigate ');
    const outline = navigation
      ? c.definition.outline.slice(1)
      : c.definition.outline;
    const criteria = c.definition.criteria.slice(0, compact ? 3 : 20);
    const retry = context.caseRetries?.[c.definition.id];
    return {
      caseId: c.definition.id,
      entryUrl: sessionEntryUrl(c.definition, context.targetUrl),
      requiresLogin: c.definition.requiresLogin !== false,
      title: c.definition.title.slice(
        0,
        compact === 2 ? 60 : compact ? 80 : 120,
      ),
      outcome: c.outcome,
      retryCount: retry?.retries ?? 0,
      lastAttempt: retry?.lastAttempt ?? (c.verdict ? 1 : 0),
      preconditions: c.definition.preconditions
        .slice(0, compact === 2 ? 1 : compact ? 2 : 4)
        .map((item) => item.slice(0, compact === 2 ? 60 : compact ? 80 : 160)),
      outline: outline
        .slice(0, compact === 2 ? 1 : compact ? 2 : 6)
        .map((step) => step.slice(0, compact === 2 ? 60 : compact ? 100 : 180)),
      criteria: criteria.map((k) => ({
        id: k.id,
        description: k.description.slice(
          0,
          compact === 2 ? 40 : compact ? 80 : 180,
        ),
        ...(!compact
          ? { sourceKind: k.sourceKind, sourceRef: k.sourceRef }
          : {}),
      })),
      ...(criteria.length < c.definition.criteria.length
        ? { criteriaOmitted: c.definition.criteria.length - criteria.length }
        : {}),
      ...(!compact ? { results: c.verdict?.criterionResults } : {}),
      report: c.verdict
        ? {
            status: c.verdict.status,
            summary: c.verdict.summary.slice(
              0,
              compact === 2 ? 120 : compact ? 200 : 400,
            ),
            verified: (c.verdict.verified ?? [])
              .slice(0, compact === 2 ? 0 : compact ? 2 : 6)
              .map((item) => item.slice(0, compact ? 100 : 160)),
            gaps: c.verdict.gaps
              .slice(0, compact === 2 ? 2 : compact ? 3 : 6)
              .map((gap) =>
                gap.slice(0, compact === 2 ? 80 : compact ? 100 : 200),
              ),
          }
        : null,
    };
  };
  const findingContext = (
    f: SessionContext['findings'][number],
    compact = 0,
  ) => ({
    id: f.id,
    title: f.title.slice(0, compact === 2 ? 60 : compact ? 80 : 120),
    status: f.status,
    triageDisposition: f.triageDisposition,
    duplicateOf: f.duplicateOf ?? null,
    ...(f.knownFindingId ? { knownFindingId: f.knownFindingId } : {}),
    ...(f.recurrenceOf ? { recurrenceOf: f.recurrenceOf } : {}),
    caseIds: f.caseIds,
    expected: f.expected.slice(0, compact === 2 ? 64 : compact ? 80 : 200),
    actual: f.actual.slice(0, compact === 2 ? 64 : compact ? 80 : 200),
  });
  const rejectedPlan = purpose === 'plan' ? rejectedPlanNotice(context) : null;
  // Earlier runs' problems, only for planning (linking happens there).
  const knownFinding = (f: Finding, compact = false) => ({
    id: f.id,
    title: f.title.slice(0, compact ? 60 : 100),
    severity: f.severity,
    status: f.status,
    triageDisposition: f.triageDisposition,
    ...(compact
      ? {}
      : { expected: f.expected.slice(0, 100), actual: f.actual.slice(0, 120) }),
  });
  const known = purpose === 'plan' ? (context.knownFindings ?? []) : [];
  // Problems marked fixed since an earlier run, to re-check (cases[].retestOf).
  const retest = purpose === 'plan' ? (context.retestFindings ?? []) : [];
  const retestFinding = (t: (typeof retest)[number], compact = false) => ({
    id: t.finding.id,
    title: t.finding.title.slice(0, compact ? 60 : 120),
    severity: t.finding.severity,
    fixedBy: t.requested
      ? 'not_yet'
      : t.finding.triageDisposition === 'closed'
        ? 'review'
        : 'zentao',
    entryUrl: t.entryUrl,
    requiresLogin: t.requiresLogin,
    ...(t.requested ? { requested: true } : {}),
    reproSteps: t.finding.reproSteps
      .slice(0, compact ? 3 : 6)
      .map((step) => step.slice(0, compact ? 80 : 160)),
    expected: t.finding.expected.slice(0, compact ? 80 : 200),
    ...(compact ? {} : { actual: t.finding.actual.slice(0, 160) }),
  });
  const observationsFor = (nodes: number, pages: number) =>
    context.observations.slice(0, pages).map((observation) => ({
      ...observation,
      nodes: planningNodes(observation.nodes, nodes).map((node) => ({
        ...node,
        text: node.text.slice(0, 100),
      })),
    }));
  const result: Record<string, unknown> = {
    // Named sessionState, not session: the model gateway redacts any member
    // called "session" (a session cookie), which blanked the whole state.
    sessionState: {
      ...context.session,
      reviewedTaskIds: undefined,
      objective: brief.slice(0, 1800),
      plan: context.session.plan.slice(0, 500),
      history: context.session.history.slice(-12).map((round) => ({
        ...round,
        reason: round.reason.slice(0, 200),
      })),
      coverageGaps: context.session.coverageGaps
        .slice(-10)
        .map((gap) => gap.slice(0, 200)),
      plannerGaps: context.session.plannerGaps?.map((gap) => gap.slice(0, 200)),
      summary: context.session.summary.slice(0, 1000),
    },
    actionPolicy: context.actionPolicy,
    taskIntent: context.taskIntent,
    writeScope: context.writeScope,
    assertionCapabilities: context.assertionCapabilities,
    signIn: context.signIn,
    remainingCases: context.remainingCases,
    remainingPages: context.remainingPages,
    ...(context.maxActionsPerCase !== undefined
      ? { maxActionsPerCase: context.maxActionsPerCase }
      : {}),
    concurrency: context.concurrency,
    caseRetryLimit: CASE_RETRY_LIMIT,
    findingCount: findings.filter((f) => f.triageDisposition !== 'duplicate')
      .length,
    ...(rejectedPlan ? { previousPlanRejected: rejectedPlan } : {}),
    activeTasks: context.activeTasks,
    sources: context.sources.slice(0, 8).map((source) => ({
      ...source,
      text: source.text.slice(0, source.kind === 'user_spec' ? 2400 : 1000),
    })),
    observations: observationsFor(40, 4),
    cases: context.cases.map((c) => caseContext(c)),
    findings: findings.map((f) => findingContext(f)),
    ...(known.length
      ? { knownFindings: known.map((f) => knownFinding(f)) }
      : {}),
    ...(retest.length
      ? { retestFindings: retest.map((t) => retestFinding(t)) }
      : {}),
    contextNote:
      '上下文包含全部用例/缺陷标识、最近执行结果、重跑次数及合并关系；长文本、部分验收描述、旧观察和旧规划轮次经过裁剪。cases[].report 仅是最近一次非复现的执行尝试；新尝试无有效报告时为 null，不得套用旧报告。activeTasks 是尚未完成的任务，不要把它们判为失败、重复派工或提前报告完成。duplicate 缺陷仅供追溯，不作为独立缺陷计数或 sameAs 目标。knownFindings 是本项目之前运行报告过的问题（只读），用于判断本运行的缺陷是不是老问题。retestFindings 是之前报告、现已标记修复（审核关闭或禅道已解决）且本运行还没复测的问题；sessionState.retests 是本运行已派出的复测及结果。',
  };
  const size = () => Buffer.byteLength(JSON.stringify(result), 'utf8');
  // Shrink page observations step by step before dropping them.
  // Fewer nodes per page before fewer pages: every observed page stays.
  if (size() > 24000) result['observations'] = observationsFor(20, 4);
  if (size() > 24000) result['observations'] = observationsFor(12, 4);
  if (size() > 24000) result['observations'] = observationsFor(8, 2);
  if (size() > 24000) result['observations'] = [];
  if (size() > 24000 && known.length)
    result['knownFindings'] = known
      .slice(0, 15)
      .map((f) => knownFinding(f, true));
  if (size() > 24000 && retest.length)
    result['retestFindings'] = retest
      .slice(0, 10)
      .map((t) => retestFinding(t, true));
  if (size() > 24000)
    result['sources'] = context.sources
      .slice(0, 4)
      .map((source) => ({ ...source, text: source.text.slice(0, 500) }));
  if (size() > 24000)
    result['cases'] = context.cases.map((c) => caseContext(c, 1));
  if (size() > 24000)
    result['findings'] = findings.map((f) => findingContext(f, 1));
  if (size() > 24000) {
    result['sessionState'] = {
      round: context.session.round,
      status: context.session.status,
      objective: brief.slice(0, 500),
      summary: context.session.summary.slice(0, 500),
      history: context.session.history.slice(-6).map((round) => ({
        round: round.round,
        reason: round.reason.slice(0, 80),
      })),
    };
    result['sources'] = context.sources
      .slice(0, 3)
      .map((source) => ({ ...source, text: source.text.slice(0, 200) }));
    result['activeTasks'] = context.activeTasks.map((task) => ({
      ...task,
      summary: task.summary.slice(0, 40),
    }));
  }
  if (size() > 24000)
    result['cases'] = context.cases.map((c) => caseContext(c, 2));
  if (size() > 24000)
    result['findings'] = findings.map((f) => findingContext(f, 2));
  return result;
}
