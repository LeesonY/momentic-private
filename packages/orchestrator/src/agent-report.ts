import { sanitizeText } from '@localqa/browser';
import type { Verdict } from '@localqa/contracts';
import {
  parseReproStepActions,
  type ReproStepAction,
} from './reproduction-recording.js';

export type AgentBlockerType = 'agent' | 'platform' | 'environment' | 'data';

const BLOCKER_REASON_CODE: Record<AgentBlockerType, string> = {
  agent: 'AGENT_BLOCKED',
  platform: 'PLATFORM_LIMITATION',
  environment: 'ENVIRONMENT_BLOCKED',
  data: 'DATA_INSUFFICIENT',
};

/**
 * Mo-style case report. The executing (or reproducing) agent submits it after
 * working through the case in its own browser; its status is the verdict.
 * The server keeps no oracle of its own; it only bounds and cleans the text.
 */
export interface AgentReport {
  reportVersion?: 2;
  status: 'passed' | 'issue_found' | 'blocked' | 'inconclusive';
  /** Optional for legacy reports; only an allowlisted value is retained. */
  blockerType?: AgentBlockerType;
  /** Exact blocked step and observed evidence; missing in legacy reports. */
  blockedStep?: string;
  blockerEvidence?: string;
  summary: string;
  verified: string[];
  gaps: string[];
  criteria: {
    criterionId: string;
    result: 'passed' | 'failed' | 'unknown';
    reason: string;
  }[];
  bug: {
    title: string;
    expected: string;
    actual: string;
    /** Minimal steps the agent actually took; absent in older reports. */
    steps?: string[];
  } | null;
  /** Frozen outline steps not yet successfully completed or verified. */
  unattemptedSteps?: string[];
  /** Optional reproducer anchors; absence never invalidates a case report. */
  reproStepActions?: ReproStepAction[];
}

export interface AgentReportExpectation {
  outline?: readonly string[];
  criteria: readonly { id: string; description: string }[];
}

/** Report fields are strict and blocker evidence is required in every response
 * (null for non-blocked outcomes); replay metadata remains optional/permissive. */
export const AGENT_REPORT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  description:
    '每份新报告必须 reportVersion=2。操作阶段已经结束，只输出报告对象本身，不要输出 done/toolCalls 等操作决定。提交前逐条核对冻结步骤和验收标准；没有尝试过的验收项如实标 unknown 并写进 gaps。目标系统服务器错误、缺第三方配置或数据不足是环境/数据限制，不是产品缺陷；报告中不得建议提 Bug。',
  additionalProperties: false,
  required: [
    'reportVersion',
    'status',
    'blockerType',
    'blockedStep',
    'blockerEvidence',
    'summary',
    'verified',
    'gaps',
    'criteria',
    'bug',
    'unattemptedSteps',
  ],
  properties: {
    reportVersion: { type: 'integer', enum: [2] },
    reproStepActions: { type: 'array', items: {} },
    status: {
      type: 'string',
      enum: ['passed', 'issue_found', 'blocked', 'inconclusive'],
      description:
        'inconclusive=存在验收项为 unknown，但没有有效证据证明是缺陷或明确阻断；用户未要求且未观察到的推测入口应保持 unknown，并在 gaps 说明不适用。有充分证据确认 user_spec 明确要求的能力缺失时，该项为 failed，报告 issue_found。blocked 表示有验收项没能完成验证，并能给出具体步骤和已观察到的证据。只因步骤尚未成功完成而剩余，且平台确认预算和时间允许继续时，blockerType 用 agent；若有证据表明目标服务报错、前置数据缺失、写操作不被授权且已无安全可做步骤，应选与证据匹配的 environment/data/platform，不得为这些正当限制标 agent。所有 criteria 均 passed 时也不得报告 blocked；空列表不能证明查询/排序/详情通过。',
    },
    blockerType: {
      type: ['string', 'null'],
      enum: ['agent', 'platform', 'environment', 'data', null],
      description:
        'blocked 时必填四选一：agent=因代理自身操作策略或能力无法完成，或仍有待完成步骤且预算/时间允许有界续做；platform=平台工具/策略/权限限制（包括未授权写操作）；environment=目标服务错误、外部前置条件缺失；data=记录为空/不足且不允许或无法安全造数。正当的 platform/environment/data 原因必须附具体观察证据；若仍有不依赖该阻断的安全待完成步骤且预算允许，应先有界续做，不得整案提前 blocked。非 blocked 状态 blockerType 必须为 null。',
    },
    blockedStep: {
      type: ['string', 'null'],
      description:
        'blocked 时必填：blockedStep 必须逐字引用某个结果为 unknown/failed 的冻结 criterion id 或 description；同时将该 criterion 标为 unknown 或 failed，不能只写“无法验证”；非 blocked 状态必须为 null。',
    },
    blockerEvidence: {
      type: ['string', 'null'],
      description:
        'blocked 时必填：给出具体已执行尝试或页面观察到的阻断证据（如服务器错误、缺 SSCRA 提示、记录数/页数）；新报告必须有非空 gaps。不要建议提 Bug；非 blocked 状态必须为 null。',
    },
    summary: { type: 'string' },
    verified: { type: 'array', items: { type: 'string' } },
    gaps: { type: 'array', items: { type: 'string' } },
    unattemptedSteps: {
      type: 'array',
      maxItems: 30,
      items: { type: 'string', maxLength: 500 },
      description:
        '列出尚未成功完成或验证的冻结 outline 步骤，逐字照录原步骤；没有则填 []。此字段供平台在预算充足时请求一次有限续做。可包括因 grant 阶段拒绝而未执行的步骤，或已尝试但只读请求失败且尚未同范围重读成功的步骤。不得列入已由后续成功动作完成的步骤，也不得把写操作结果未知/可能已生效的操作列为可重放步骤。',
    },
    criteria: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      description:
        '必须恰好覆盖冻结用例中的每个 criterionId 一次，不增不漏；blocked 至少有一条结果为 unknown 或 failed，且与 blockedStep 指向的验收项一致。',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['criterionId', 'result', 'reason'],
        properties: {
          criterionId: { type: 'string' },
          result: { type: 'string', enum: ['passed', 'failed', 'unknown'] },
          reason: { type: 'string' },
        },
      },
    },
    bug: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['title', 'expected', 'actual', 'steps'],
      properties: {
        title: { type: 'string' },
        expected: { type: 'string' },
        actual: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
      },
    },
  },
};

const text = (value: unknown, max: number): string =>
  typeof value === 'string'
    ? sanitizeText(value).replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
const list = (value: unknown, items: number, max: number): string[] =>
  Array.isArray(value)
    ? value
        .map((item) => text(item, max))
        .filter(Boolean)
        .slice(0, items)
    : [];

/** Bounded, cleaned report, or null when the agent submitted none usable. */
export function parseAgentReport(
  value: unknown,
  expectation?: AgentReportExpectation,
): AgentReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const rawStatus = row['status'];
  const reportVersion = row['reportVersion'];
  const hasBlockerMetadata =
    Object.prototype.hasOwnProperty.call(row, 'blockerType') ||
    Object.prototype.hasOwnProperty.call(row, 'blockedStep') ||
    Object.prototype.hasOwnProperty.call(row, 'blockerEvidence');
  const isLegacy = reportVersion === undefined && !hasBlockerMetadata;
  if (reportVersion !== 2 && !isLegacy) return null;
  const rawBlockerType = row['blockerType'];
  if (
    rawStatus !== 'passed' &&
    rawStatus !== 'issue_found' &&
    rawStatus !== 'blocked' &&
    !(reportVersion === 2 && rawStatus === 'inconclusive')
  )
    return null;
  const criteria = Array.isArray(row['criteria'])
    ? row['criteria']
        .filter(
          (item): item is Record<string, unknown> =>
            !!item && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item) => ({
          criterionId: text(item['criterionId'], 64),
          result: (['passed', 'failed', 'unknown'].includes(
            item['result'] as string,
          )
            ? item['result']
            : 'unknown') as AgentReport['criteria'][number]['result'],
          reason: text(item['reason'], 1000),
        }))
        .filter((item) => item.criterionId)
        .slice(0, 20)
    : [];
  const bug =
    row['bug'] && typeof row['bug'] === 'object' && !Array.isArray(row['bug'])
      ? (row['bug'] as Record<string, unknown>)
      : null;
  const blockerType =
    (rawStatus === 'blocked' || rawStatus === 'inconclusive') &&
    ['agent', 'platform', 'environment', 'data'].includes(
      rawBlockerType as string,
    )
      ? (row['blockerType'] as AgentBlockerType)
      : undefined;
  const blockedStep = text(row['blockedStep'], 500);
  const blockerEvidence = text(row['blockerEvidence'], 1000);
  const sourceGaps = list(row['gaps'], 30, 2000);
  const sourceUnattemptedSteps = list(row['unattemptedSteps'], 30, 500);
  const allowedOutline = expectation?.outline;
  const unattemptedSteps = [...new Set(sourceUnattemptedSteps)].filter(
    (step) =>
      (!allowedOutline || allowedOutline.includes(step)) &&
      !/^【范围：.*】$/.test(step),
  );
  const criteriaAllPassed =
    criteria.length > 0 &&
    criteria.every((criterion) => criterion.result === 'passed');
  const expectedCriterionIds = expectation?.criteria.map(({ id }) => id);
  const reportedCriterionIds = criteria.map(({ criterionId }) => criterionId);
  const expectedCriteriaMatch =
    !expectation ||
    (reportedCriterionIds.length === expectedCriterionIds!.length &&
      new Set(reportedCriterionIds).size === expectedCriterionIds!.length &&
      expectedCriterionIds!.every((id) => reportedCriterionIds.includes(id)));
  // The per-criterion results already locate the unfinished check, and agents
  // usually name the outline step they stopped at, so free wording is fine.
  // Naming a criterion that the same report passed is a contradiction.
  const blockedStepNamesPassedCriterion =
    !!expectation &&
    expectation.criteria.some((criterion) => {
      const expectedStep = text(criterion.description, 500) || criterion.id;
      const judged = criteria.find((item) => item.criterionId === criterion.id);
      return (
        (blockedStep === criterion.id || blockedStep === expectedStep) &&
        judged?.result === 'passed'
      );
    });
  const incompleteBlock =
    !isLegacy &&
    rawStatus === 'blocked' &&
    (!blockerType ||
      !blockedStep ||
      !blockerEvidence ||
      criteria.length === 0 ||
      sourceGaps.length === 0 ||
      criteriaAllPassed ||
      !expectedCriteriaMatch ||
      blockedStepNamesPassedCriterion);
  const status: AgentReport['status'] = incompleteBlock
    ? 'inconclusive'
    : rawStatus;
  const incompleteBlockGap =
    'blocked 报告缺少阻断类别、与冻结验收项对应的具体步骤、非空 gaps/可观察证据，或与全项 passed 的标准相矛盾；已降级为 inconclusive。';
  const blockerGap =
    status === 'blocked' && !isLegacy
      ? `阻断步骤：${blockedStep}；已观察到的阻断证据：${blockerEvidence}`
      : null;
  const reportedGaps = incompleteBlock
    ? [...sourceGaps.slice(0, 29), incompleteBlockGap]
    : blockerGap && !sourceGaps.some((gap) => gap.includes(blockerEvidence))
      ? [...sourceGaps.slice(0, 29), blockerGap]
      : sourceGaps;
  const anchors = parseReproStepActions(row['reproStepActions']);
  return {
    ...(reportVersion === 2 ? { reportVersion: 2 as const } : {}),
    status,
    ...(blockerType ? { blockerType } : {}),
    ...(status === 'blocked' ? { blockedStep, blockerEvidence } : {}),
    ...(anchors.length ? { reproStepActions: anchors } : {}),
    unattemptedSteps,
    summary: incompleteBlock
      ? `${text(row['summary'], 1700) || '执行代理未能完成验证。'} 报告未说明具体阻断步骤和可观察依据。`.slice(
          0,
          2000,
        )
      : text(row['summary'], 2000),
    verified: list(row['verified'], 30, 2000),
    gaps: reportedGaps.slice(0, 30),
    criteria,
    bug:
      bug && text(bug['title'], 200)
        ? {
            title: text(bug['title'], 200),
            expected: text(bug['expected'], 2000),
            actual: text(bug['actual'], 2000),
            ...(list(bug['steps'], 12, 300).length
              ? { steps: list(bug['steps'], 12, 300) }
              : {}),
          }
        : null,
  };
}

/** The verdict fields an agent report decides. A missing report is inconclusive. */
export function verdictFromReport(
  report: AgentReport | null,
  reason?: string,
): Pick<Verdict, 'status' | 'reasonCode' | 'summary' | 'gaps' | 'verified'> {
  if (!report)
    return {
      status: 'inconclusive',
      reasonCode: reason ?? 'AGENT_REPORT_MISSING',
      summary: '执行代理没有提交有效的报告，无法判定。',
      gaps: ['执行代理没有提交有效的报告。'],
      verified: [],
    };
  return {
    status: report.status,
    reasonCode:
      reason ??
      (report.status === 'passed'
        ? 'AGENT_VERIFIED'
        : report.status === 'issue_found'
          ? 'AGENT_ISSUE_FOUND'
          : report.status === 'inconclusive'
            ? report.blockerType && report.blockerType !== 'agent'
              ? BLOCKER_REASON_CODE[report.blockerType]
              : 'AGENT_INCONCLUSIVE'
            : BLOCKER_REASON_CODE[report.blockerType ?? 'agent']),
    summary:
      report.summary ||
      (report.status === 'passed'
        ? '执行代理确认用例符合验收标准。'
        : report.status === 'issue_found'
          ? '执行代理发现与验收标准不符的表现。'
          : report.status === 'inconclusive'
            ? '执行代理未提供具体阻断步骤和证据，无法判定。'
            : '执行代理未能完成验证。'),
    gaps: report.gaps,
    verified: report.verified,
  };
}
