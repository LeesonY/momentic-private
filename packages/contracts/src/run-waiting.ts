import type { RunWaitingReason } from './generated/types.js';

/** Exact user-facing notice returned when creating a run whose bound model breaker is open. */
export const MODEL_OUTAGE_STARTUP_NOTICE =
  '模型服务暂不可用，任务会排队等待，最长 60 分钟' as const;

/** Maximum cumulative model provider outage wait per run (60 minutes in ms). */
export const RUN_MODEL_OUTAGE_MAX_WAIT_MS = 3_600_000 as const;

/** Maximum total wait per task while the same account is in use by another task (10 minutes in ms). */
export const RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS = 600_000 as const;

/** auth_sign_in_busy summary, shared by the API and the web fallback copy. */
export const RUN_AUTH_SIGN_IN_BUSY_SUMMARY = '同一账号正被其他任务使用';

/** auth_sign_in_busy cap wording, shared by the API and the web fallback copy. */
export const RUN_AUTH_SIGN_IN_BUSY_CAP_NOTICE =
  '每个任务最多累计等待 10 分钟，超时后按登录未成功处理';

/** Who holds the account, shared by the API and the web fallback copy. */
export const RUN_AUTH_SIGN_IN_BUSY_HOLDER =
  '同一账号正被其他任务使用（正在登录，或独占运行占用）';

export const RUN_WAITING_REASONS: readonly RunWaitingReason[] = Object.freeze([
  'model_outage',
  'auth_sign_in_busy',
  'exclusive_run',
  'concurrency_reservation',
  'browser_slots_full',
  'control_slots_full',
  'retry_backoff',
]);
