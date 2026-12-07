import type { SessionDecision, RunConfig } from '@localqa/contracts';
import { withinWriteScope } from '@localqa/browser';
import {
  NON_SUBMITTING_PERMISSION_GAP,
  WRITE_SCOPE_FROZEN_GAP,
} from '@localqa/orchestrator';

/** The API freezes actionPolicy at run creation. A reply to an AI question
 * cannot elevate it, so these requests must become a coverage gap instead
 * of a paid clarification loop. Other questions remain answerable. */
export function finishPermissionLockedQuestion(
  actionPolicy: RunConfig['actionPolicy'],
  decision: SessionDecision,
): SessionDecision | null {
  if (actionPolicy !== 'non_submitting' || decision.action !== 'ask')
    return null;
  const question = decision.question ?? '';
  const permissionTerms =
    /actionPolicy|writeScope|non_submitting|approved_workflows|允许业务操作|(?:提交|写入|操作)权限|(?:提交|写入)授权|授权(?:创建|删除|修改|提交)|(?:开启|授予).{0,15}(?:权限|写操作|提交)/i;
  if (!permissionTerms.test(question)) return null;
  return {
    action: 'finish',
    ...(decision.title ? { title: decision.title } : {}),
    rationale:
      '当前运行是只读策略，无法在会话中追加业务写入权限。请结束后新建允许业务操作的运行。',
    cases: [],
    exploreTargets: [],
    ...(decision.duplicateFindings
      ? { duplicateFindings: decision.duplicateFindings }
      : {}),
    ...(decision.retryCaseIds ? { retryCaseIds: decision.retryCaseIds } : {}),
    coverageGaps: [
      ...new Set([...decision.coverageGaps, NON_SUBMITTING_PERMISSION_GAP]),
    ].slice(0, 20),
  };
}
// An approved-workflows question that asks to widen the frozen writeScope to
// another origin or path (P6). Only that request is intercepted: questions
// about test data, the target system's own accounts or roles, or business
// expectations stay answerable.
const WRITE_SCOPE_TERM = String.raw`(?:writeScope|写入范围|写权限范围|批准的工作流|approved[ _]workflows)`;
const WIDEN_VERB = String.raw`(?:扩大|扩展|扩充|放宽|放开|增加|添加到|加入|纳入|列入|加到|放进|包含在|包括在|覆盖到|修改|调整|变更|更新)`;
const WRITE_SCOPE_EXPANSION: readonly RegExp[] = [
  new RegExp(`${WIDEN_VERB}[^？?。\\n]{0,30}${WRITE_SCOPE_TERM}`, 'i'),
  new RegExp(
    `${WRITE_SCOPE_TERM}[^？?。\\n]{0,12}(?:扩大|扩展|扩充|放宽|放开|增加|修改|调整|变更|更新|加入|纳入)`,
    'i',
  ),
  /\b(?:expand|extend|widen|broaden|enlarge|update|change|modify)\b[^?\n]{0,40}\bwrite\s*scope\b/i,
  /\b(?:add|include)\b[^?\n]{0,60}\b(?:to|in|into)\s+(?:the\s+)?write\s*scope\b/i,
  // "将测试范围扩展到站点的表单页面，并创建测试数据": the scope of the pages
  // where data would be written, not the coverage of a read-only check.
  /(?:测试|操作|授权)范围[^？?。\n]{0,8}(?:扩大|扩展|扩充|放宽)[^？?\n]{0,60}(?:创建|新建|新增|编辑|修改|删除|提交|写入|测试数据)/,
];

/** True for an approved-workflows ask that requests widening writeScope. */
export function isWriteScopeExpansionAsk(
  actionPolicy: RunConfig['actionPolicy'],
  decision: SessionDecision,
): boolean {
  if (actionPolicy !== 'approved_workflows' || decision.action !== 'ask')
    return false;
  const question = decision.question ?? '';
  return WRITE_SCOPE_EXPANSION.some((pattern) => pattern.test(question));
}

const QUESTION_URL = /https?:\/\/[^\s"'`<>()，。；：？！、）】」”]+/giu;

/** The planner's one retry after a rejected writeScope question: why it was
 * rejected and, for each address the question names, whether the frozen
 * writeScope (same-origin path prefixes) already covers it. */
export function writeScopeAskRejection(
  writeScope: readonly string[],
  question: string,
): {
  reasonCode: 'WRITE_SCOPE_FROZEN';
  writeScope: string[];
  urls: { url: string; withinWriteScope: boolean }[];
  instruction: string;
} {
  const urls = [
    ...new Set(
      (question.match(QUESTION_URL) ?? []).map((url) =>
        url.replace(/[.,;:!?]+$/u, ''),
      ),
    ),
  ]
    .slice(0, 5)
    .map((url) => ({
      url: url.slice(0, 300),
      withinWriteScope: withinWriteScope(url, writeScope),
    }));
  return {
    reasonCode: 'WRITE_SCOPE_FROZEN',
    writeScope: writeScope.slice(0, 20).map((value) => value.slice(0, 300)),
    urls,
    instruction:
      '上一轮 action=ask 请求扩大或修改 writeScope，已被平台拒绝，没有发给用户：actionPolicy 与 writeScope 在创建运行时已冻结，回复提问无法扩权。writeScope 按同源 URL 路径前缀匹配：根路径（如 http://host/）已覆盖该同源站点的全部子路径页面，/a 覆盖 /a 及 /a/...，不覆盖其他源。urls[].withinWriteScope=true 的地址已在授权范围内，可直接写 cases 在这些页面执行业务写测试；探索代理阶段的写操作被拒（BUSINESS_WRITE_REQUIRES_CASE）是因为探索未绑定用例，而不是缺少 writeScope。确实在 writeScope 之外的写操作记入 coverageGaps，然后继续测其他可测项或 action=finish。请重新输出一份 SessionDecision；如果再次用 action=ask 请求扩大 writeScope，会话将直接收尾。',
  };
}

/** The second writeScope question in one planning round ends the session. */
export function finishWriteScopeExpansionAsk(
  decision: SessionDecision,
): SessionDecision {
  return {
    action: 'finish',
    ...(decision.title ? { title: decision.title } : {}),
    rationale:
      '当前运行的 writeScope 在创建会话时已冻结，会话中无法扩大写入范围；主 AI 被告知后仍请求扩权，本轮收尾。',
    cases: [],
    exploreTargets: [],
    ...(decision.duplicateFindings
      ? { duplicateFindings: decision.duplicateFindings }
      : {}),
    ...(decision.retryCaseIds ? { retryCaseIds: decision.retryCaseIds } : {}),
    coverageGaps: [
      ...new Set([...decision.coverageGaps, WRITE_SCOPE_FROZEN_GAP]),
    ].slice(0, 20),
  };
}
