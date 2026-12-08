import type { PoolClient } from 'pg';
import {
  MODEL_OUTAGE_STARTUP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_CAP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_HOLDER,
  RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  RUN_AUTH_SIGN_IN_BUSY_SUMMARY,
  RUN_MODEL_OUTAGE_MAX_WAIT_MS,
  parseContract,
  type Run,
  type RunWaiting,
  type RunWaitingReason,
} from '@localqa/contracts';

export interface RunWaitingSlotLimits {
  platformSlots?: number | undefined;
  projectSlots?: number | undefined;
  controlSlots?: number | undefined;
}

export interface RawRunWaitingRow {
  run_id: string;
  reason: string | null;
  subreason: string | null;
  since: Date | string | null;
  waited_ms: string | number | null;
  cooldown_until: Date | string | null;
  available_at: Date | string | null;
  max_wait_ms: string | number | null;
  deadline_at: Date | string | null;
  model_outage_active: boolean | null;
}

export interface RunWaitingProjection {
  waiting: RunWaiting | null;
  modelOutageActive: boolean;
}

const VALID_REASONS: ReadonlySet<RunWaitingReason> = new Set([
  'model_outage',
  'auth_sign_in_busy',
  'exclusive_run',
  'concurrency_reservation',
  'browser_slots_full',
  'control_slots_full',
  'retry_backoff',
]);

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function toSafeInt(
  value: string | number | null | undefined,
  fallback = 0,
): number {
  if (value === null || value === undefined) return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(864_000_000, Math.floor(n)));
}

function normalizeSlotLimit(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? value
    : fallback;
}

/** Human-readable Chinese duration string without server-timezone ambiguity. */
export function formatRunWaitingDurationZh(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms));
  if (clamped < 1000) return '不足 1 秒';
  const totalSeconds = Math.floor(clamped / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours} 小时 ${remMinutes} 分钟` : `${hours} 小时`;
}

function describeRunWaiting(
  reason: RunWaitingReason,
  subreason: string | null,
  input: {
    waitedMs: number;
    cooldownUntil: string | null;
    availableAt: string | null;
    maxWaitMs: number | null;
    deadlineAt: string | null;
    nowMs: number;
  },
): { summary: string; detail: string } {
  const { waitedMs, cooldownUntil, availableAt, deadlineAt, nowMs } = input;
  switch (reason) {
    case 'model_outage': {
      const waitedLabel = formatRunWaitingDurationZh(waitedMs);
      const cooldownMs =
        cooldownUntil !== null ? Date.parse(cooldownUntil) - nowMs : 0;
      if (subreason === 'half_open_probe') {
        return {
          summary: '模型服务恢复探测中，排队等待恢复',
          detail: `模型服务正在进行恢复探测，当前任务排队等待探测结果（已等待 ${waitedLabel} / 最长 60 分钟）。`,
        };
      }
      if (Number.isFinite(cooldownMs) && cooldownMs > 0) {
        return {
          summary: '模型服务暂不可用，排队等待恢复',
          detail: `模型服务触发熔断保护，预计 ${formatRunWaitingDurationZh(cooldownMs)}后尝试恢复探测（已等待 ${waitedLabel} / 最长 60 分钟）。`,
        };
      }
      // awaiting_probe: the cooldown has ended and no probe runs yet; the
      // next claimed task becomes the half-open probe.
      return {
        summary: '模型服务暂不可用，等待探测恢复',
        detail: `模型服务熔断冷却已到期，等待下一次恢复探测（已等待 ${waitedLabel} / 最长 60 分钟）。`,
      };
    }
    case 'auth_sign_in_busy': {
      // since/deadline are unknown (null) when the task's contentionSince
      // could not be read; then no elapsed time is claimed.
      const retryMs =
        availableAt !== null ? Date.parse(availableAt) - nowMs : 0;
      const untilDeadlineMs =
        deadlineAt !== null ? Date.parse(deadlineAt) - nowMs : Number.NaN;
      const next =
        Number.isFinite(retryMs) && retryMs > 0
          ? `本任务预计 ${formatRunWaitingDurationZh(retryMs)}后重试登录`
          : '本任务即将重试登录';
      const waited =
        deadlineAt === null
          ? ''
          : Number.isFinite(untilDeadlineMs) && untilDeadlineMs > 0
            ? `（已累计等待 ${formatRunWaitingDurationZh(waitedMs)}，最多再等 ${formatRunWaitingDurationZh(untilDeadlineMs)}）`
            : `（已累计等待 ${formatRunWaitingDurationZh(waitedMs)}）`;
      return {
        summary: RUN_AUTH_SIGN_IN_BUSY_SUMMARY,
        detail: `${RUN_AUTH_SIGN_IN_BUSY_HOLDER}，${next}；${RUN_AUTH_SIGN_IN_BUSY_CAP_NOTICE}${waited}。`,
      };
    }
    case 'exclusive_run':
      return {
        summary: '等待独占登录账号释放',
        detail:
          '所选登录配置为独占运行模式，另一个会话正在用该账号执行需要登录的任务，本会话需要登录的任务排队等它结束后再领取。',
      };
    case 'retry_backoff': {
      const waitedLabel = formatRunWaitingDurationZh(waitedMs);
      const remainingMs =
        availableAt !== null ? Date.parse(availableAt) - nowMs : 0;
      if (Number.isFinite(remainingMs) && remainingMs > 0) {
        return {
          summary: '瞬态错误重试退避等待中',
          detail: `上一轮请求遇到瞬态异常，任务正在退避等待，预计 ${formatRunWaitingDurationZh(remainingMs)}后自动重试（本次退避已等 ${waitedLabel}）。`,
        };
      }
      return {
        summary: '瞬态错误重试退避等待中',
        detail: `上一轮请求遇到瞬态异常，退避时间已到，即将自动重试（本次退避已等 ${waitedLabel}）。`,
      };
    }
    case 'control_slots_full':
      return {
        summary: '控制槽位已满，排队等待规划槽位',
        detail:
          '当前平台规划与汇总控制槽位已占满，任务正在排队等待空闲控制槽位。',
      };
    case 'concurrency_reservation':
      if (subreason === 'write_hold') {
        return {
          summary: '等待前置业务写入结果确认',
          detail:
            '存在未决业务写入操作，正在等待结果确认后再继续推进（最长等待 15 秒）。',
        };
      }
      if (subreason === 'project_slots') {
        return {
          summary: '项目并发配额已满，排队等待空闲并发',
          detail:
            '当前项目的并发执行预约已达上限，任务正在排队等待项目内其他任务释放并发配额。',
        };
      }
      return {
        summary: '项目并发配额已满，排队等待空闲并发',
        detail:
          '当前项目的并发执行预约已达上限，任务正在排队等待项目内其他任务释放并发配额。',
      };
    case 'browser_slots_full':
      return {
        summary: '浏览器槽位已满，排队等待空闲槽位',
        detail:
          '当前平台浏览器执行槽位已全部占满，任务正在排队等待空闲浏览器槽位。',
      };
  }
}

export function buildRunWaitingDto(
  row: RawRunWaitingRow,
  nowMs = Date.now(),
): RunWaiting | null {
  if (!row.reason || !VALID_REASONS.has(row.reason as RunWaitingReason)) {
    return null;
  }
  const reason = row.reason as RunWaitingReason;
  const since = toIsoString(row.since);
  const waitedMs = toSafeInt(row.waited_ms, 0);
  const cooldownUntil = toIsoString(row.cooldown_until);
  const availableAt = toIsoString(row.available_at);
  const rawMax =
    row.max_wait_ms !== null && row.max_wait_ms !== undefined
      ? Math.max(
          1,
          toSafeInt(
            row.max_wait_ms,
            reason === 'auth_sign_in_busy'
              ? RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS
              : RUN_MODEL_OUTAGE_MAX_WAIT_MS,
          ),
        )
      : reason === 'model_outage'
        ? RUN_MODEL_OUTAGE_MAX_WAIT_MS
        : reason === 'auth_sign_in_busy'
          ? RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS
          : null;
  const deadlineAt = toIsoString(row.deadline_at);
  const { summary, detail } = describeRunWaiting(reason, row.subreason, {
    waitedMs,
    cooldownUntil,
    availableAt,
    maxWaitMs: rawMax,
    deadlineAt,
    nowMs,
  });
  return parseContract('RunWaiting', {
    reason,
    summary,
    detail,
    since,
    waitedMs,
    cooldownUntil,
    availableAt,
    maxWaitMs: rawMax,
    deadlineAt,
  });
}

/** The largest run page the API asks about (GET /runs limit is at most 100). */
export const RUN_WAITING_MAX_IDS = 100;

/** Constant-code log line: no run ids, SQL text or values. */
function logRunWaitingUnavailable(error: unknown): void {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code: unknown }).code).slice(0, 16)
      : 'unknown';
  console.warn(JSON.stringify({ event: 'run.waiting.unavailable', code }));
}

/**
 * Batch-query waiting states for up to a page of run IDs in a single SQL statement.
 * Passing an empty `runIds` list executes zero queries.
 */
export async function readRunWaitingMap(
  client: PoolClient,
  projectId: string,
  runIds: readonly string[],
  slots: RunWaitingSlotLimits = {},
  nowMs = Date.now(),
): Promise<Map<string, RunWaitingProjection>> {
  const uniqueIds = [...new Set(runIds)].slice(0, RUN_WAITING_MAX_IDS);
  if (uniqueIds.length === 0) return new Map();

  const platformSlots = normalizeSlotLimit(slots.platformSlots, 4);
  const projectSlots = normalizeSlotLimit(slots.projectSlots, platformSlots);
  const controlSlots = normalizeSlotLimit(slots.controlSlots, platformSlots);

  // The waiting state is decoration. A failure must neither fail the read
  // nor abort the caller's transaction: run it under a savepoint and degrade
  // to "no waiting state" with a constant log code.
  let rows: RawRunWaitingRow[];
  await client.query('SAVEPOINT run_waiting_read');
  try {
    rows = (
      await client.query<RawRunWaitingRow>(
        `SELECT
           run_id,
           reason,
           subreason,
           since,
           waited_ms,
           cooldown_until,
           available_at,
           max_wait_ms,
           deadline_at,
           model_outage_active
         FROM run_waiting($1::uuid, $2::uuid[], $3::integer, $4::integer, $5::integer)`,
        [projectId, uniqueIds, platformSlots, projectSlots, controlSlots],
      )
    ).rows;
    await client.query('RELEASE SAVEPOINT run_waiting_read');
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT run_waiting_read');
    await client.query('RELEASE SAVEPOINT run_waiting_read');
    logRunWaitingUnavailable(error);
    return new Map();
  }

  const out = new Map<string, RunWaitingProjection>();
  for (const row of rows) {
    let waiting: RunWaiting | null = null;
    try {
      waiting = buildRunWaitingDto(row, nowMs);
    } catch (error) {
      logRunWaitingUnavailable(error);
    }
    out.set(row.run_id, {
      waiting,
      modelOutageActive: row.model_outage_active === true,
    });
  }
  return out;
}

export function isRunWaitingCandidate(
  run: Pick<Run, 'status' | 'terminationReason'>,
): boolean {
  return (
    (run.status === 'queued' || run.status === 'running') &&
    run.terminationReason === null
  );
}

/**
 * Decorate a list/page of runs with `waiting` in O(1) SQL:
 * - 0 queries when every run on the page is terminal, cancelling, or awaiting_input;
 * - 1 batch query across all active (`queued` / `running`) runs on the page.
 */
export async function decorateRunsWithWaiting(
  client: PoolClient,
  projectId: string,
  runs: readonly Run[],
  slots: RunWaitingSlotLimits = {},
): Promise<Run[]> {
  if (runs.length === 0) return [];
  const activeIds = runs
    .filter((run) => isRunWaitingCandidate(run))
    .map((run) => run.id);
  if (activeIds.length === 0) {
    return runs.map((run) => ({ ...run, waiting: null }));
  }
  const projections = await readRunWaitingMap(
    client,
    projectId,
    activeIds,
    slots,
  );
  return runs.map((run) => ({
    ...run,
    waiting: isRunWaitingCandidate(run)
      ? (projections.get(run.id)?.waiting ?? null)
      : null,
  }));
}

/**
 * Decorate a newly created run response with immediate `waiting` projection and,
 * when the bound model circuit breaker is open, `startupNotice`.
 */
export async function decorateCreatedRun(
  client: PoolClient,
  run: Run,
  slots: RunWaitingSlotLimits = {},
): Promise<Run> {
  if (!isRunWaitingCandidate(run)) {
    return { ...run, waiting: null, startupNotice: null };
  }
  const projections = await readRunWaitingMap(
    client,
    run.projectId,
    [run.id],
    slots,
  );
  const projection = projections.get(run.id);
  const startupNotice =
    projection?.modelOutageActive ||
    projection?.waiting?.reason === 'model_outage'
      ? MODEL_OUTAGE_STARTUP_NOTICE
      : null;
  return {
    ...run,
    waiting: projection?.waiting ?? null,
    startupNotice,
  };
}
