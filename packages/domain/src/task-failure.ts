/** Constant-only diagnostics: never persist exception messages or model/page text. */
export const TRANSIENT_REPRODUCTION_FAILURES = new Set([
  'MODEL_FAILURE',
  'MODEL_VALIDATION_FAILED',
  'MODEL_INVALID_JSON',
  'MODEL_SCHEMA_MISMATCH',
  'MODEL_TOOL_CONTRACT_INVALID',
  'MODEL_OUTPUT_TRUNCATED',
  'MODEL_TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'RATE_LIMITED',
  'BROWSER_UNAVAILABLE',
  'WORKER_FAILURE',
  'TASK_INTERRUPTED',
  'LEASE_EXPIRED',
]);

const outcomes: Record<string, string> = {
  partial_output: '模型返回了不完整的内容，已停止自动重试。',
  malformed: '模型输出不合规（修复后仍不符合 Schema）',
  refused: '模型拒绝了请求',
  timeout: '模型请求超时',
  provider_error: '模型服务返回错误',
  provider_rejected:
    '模型服务拒绝了请求（HTTP 4xx：请求格式或参数不被接受），没有得到模型输出',
  unavailable: '模型服务暂不可用',
  rate_limited: '模型服务请求被限流',
  not_configured: '模型服务配置缺失或不可用',
  capability_missing: '模型缺少所需能力',
  billing_required: '模型服务余额或计费配置不可用',
  budget_exceeded: '模型调用预算已用完',
  context_exceeded: '单次模型请求超出模型的上下文窗口或回复长度上限',
};
export function taskFailure(
  code: string,
  outcome?: string,
): { code: string; detail: string } {
  const safeCode = /^[A-Z][A-Z0-9_]{1,47}$/.test(code)
    ? code
    : 'WORKER_FAILURE';
  const safeOutcome =
    outcome && Object.hasOwn(outcomes, outcome) ? outcome : null;
  const detail = safeOutcome
    ? `${safeOutcome}: ${outcomes[safeOutcome]}`
    : safeCode === 'ACTION_OUTCOME_UNKNOWN'
      ? '写操作结果未知，需人工核对。不要重放；先只读核对业务状态。'
      : safeCode === 'ACTION_WRITE_PENDING'
        ? '关联写操作尚未结算，在限定时间内未能确认，本次没有结论。不要重放。'
        : safeCode === 'BUSINESS_WRITE_REQUIRES_CASE'
          ? '探索任务没有关联具体用例，不能执行已分类的业务写操作。请先规划用例。'
          : safeCode === 'LEASE_EXPIRED'
            ? '租约丢失，任务未完成'
            : safeCode === 'TASK_INTERRUPTED'
              ? '任务执行中断，未得到复现结论'
              : safeCode === 'WORKER_FAILURE'
                ? '执行器偶发失败，任务未完成'
                : `任务未完成（${safeCode}）`;
  return { code: safeCode, detail: detail.slice(0, 300) };
}
