import type { RunWaitingReason } from './generated/types.js';

/** Exact user-facing notice returned when creating a run whose bound model breaker is open. */
export const MODEL_OUTAGE_STARTUP_NOTICE =
  '模型服务暂不可用，任务会排队等待，最长 60 分钟' as const;

/** Maximum cumulative model provider outage wait per run (60 minutes in ms). */
export const RUN_MODEL_OUTAGE_MAX_WAIT_MS = 3_600_000 as const;

export const RUN_WAITING_REASONS: readonly RunWaitingReason[] = Object.freeze([
  'model_outage',
  'exclusive_run',
  'concurrency_reservation',
  'browser_slots_full',
  'control_slots_full',
  'retry_backoff',
]);
