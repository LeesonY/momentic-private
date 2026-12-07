/**
 * Terminal-reason rules shared by Coordinator.finalize and
 * SessionAgent.finishRun. Keep them here only, so the run record, the
 * session report and the UI cannot disagree.
 */

/** Coverage gap of a non_submitting question that asked for write permission. */
export const NON_SUBMITTING_PERMISSION_GAP =
  '运行策略为 non_submitting：本次未执行创建、提交、修改或删除等写操作；须重新创建明确授权的运行。';
/** Coverage gap of an approved-workflows session that kept asking to widen writeScope. */
export const WRITE_SCOPE_FROZEN_GAP =
  '运行权限与 writeScope 在创建会话时已冻结，无法在会话中扩大写入范围；超出已授权范围的写操作未执行，须在环境设置中调整 writeScope 后新建运行。';
const PERMISSION_QUESTION_GAPS: ReadonlySet<string> = new Set([
  NON_SUBMITTING_PERMISSION_GAP,
  WRITE_SCOPE_FROZEN_GAP,
]);

/** The session ended because its question asked for a frozen permission. */
export function endedOnPermissionQuestion(gaps: readonly string[]): boolean {
  return gaps.some((gap) =>
    [...PERMISSION_QUESTION_GAPS].some((marker) => gap.includes(marker)),
  );
}

export interface SessionOutcomeFacts {
  status: 'completed' | 'cancelled';
  reason: string;
  taskIntent?: string | undefined;
  /** Cases with an execution attempt. */
  attempted: number;
  /** Retained (non-duplicate) findings. */
  findings: number;
  /** An explorer reached a page that answered below 400 (or without a status). */
  reachedPage: boolean;
  /** See endedOnPermissionQuestion. */
  permissionQuestion: boolean;
}

/**
 * A session-managed run that ends "normally" without one executed case, one
 * reachable explored page or one finding did not start testing: it is a setup
 * failure (entry unreachable, or every explored page answered 4xx/5xx), not a
 * completed test. Plan-only runs, user cancellations, other stop reasons and a
 * session that ended on a permission question keep their own reason.
 * Only session-managed runs reach this rule (finishRun is session-only).
 */
export function sessionTerminalReason(facts: SessionOutcomeFacts): string {
  return facts.status === 'completed' &&
    facts.reason === 'normal' &&
    facts.taskIntent !== 'plan' &&
    facts.attempted === 0 &&
    facts.findings === 0 &&
    !facts.reachedPage &&
    !facts.permissionQuestion
    ? 'setup_failure'
    : facts.reason;
}

/**
 * Model outages and unrecovered worker crashes keep a run that already produced
 * executed cases, explored pages or findings as completed/partial, and fail a
 * run with zero progress.
 */
export function preservesPartialProgress(reason: string): boolean {
  return reason === 'model_failure' || reason === 'worker_failure';
}
