import {
  MODEL_OUTAGE_STARTUP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_CAP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_HOLDER,
  RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  RUN_AUTH_SIGN_IN_BUSY_SUMMARY,
  RUN_MODEL_OUTAGE_MAX_WAIT_MS,
  type Run,
  type RunWaiting,
  type RunWaitingReason,
} from '@localqa/contracts';

export {
  MODEL_OUTAGE_STARTUP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  RUN_MODEL_OUTAGE_MAX_WAIT_MS,
};

export type RunLikeForWaiting = Pick<Run, 'status'> & {
  id?: string;
  phase?: Run['phase'];
  waiting?: RunWaiting | null;
  startupNotice?: string | null;
};

export interface RunWaitingMetric {
  label: string;
  value: string;
}

export interface RunWaitingDetailView {
  reason: RunWaitingReason;
  tone: 'warning' | 'info';
  shortLabel: string;
  headline: string;
  description: string;
  timelineLine: string;
  metrics: RunWaitingMetric[];
}

/**
 * Duration-clock semantics for `RunWaiting.since` / `RunWaiting.waitedMs`,
 * matching `055_run_waiting_sign_in_busy.sql`:
 * - `backoff`: retry_backoff from the start of the current backoff; auth_sign_in_busy
 *   from the task's first contention (cumulative, at most 10 minutes per task;
 *   unknown when `since` is null).
 * - `queue`: measured from when the task became claimable in the queue.
 * - `outage`: cumulative circuit-breaker outage wait across the run (up to 60 minutes).
 */
export type RunWaitingDurationKind = 'backoff' | 'queue' | 'outage';

export function runWaitingDurationKind(
  reason: RunWaitingReason,
): RunWaitingDurationKind {
  if (reason === 'model_outage') return 'outage';
  if (reason === 'auth_sign_in_busy' || reason === 'retry_backoff') {
    return 'backoff';
  }
  return 'queue';
}

/** auth_sign_in_busy without a readable contention start: no elapsed time. */
function authBusySinceKnown(
  waiting: Pick<RunWaiting, 'since' | 'waitedMs'>,
): boolean {
  return waiting.since != null || waiting.waitedMs > 0;
}

/**
 * The write-confirmation hold (concurrency_reservation/write_hold) is the only
 * capped concurrency_reservation: it counts from the hold, not from when a task
 * became claimable, so it is never labelled as queueing.
 */
function isWriteHold(
  waiting: Pick<RunWaiting, 'reason' | 'maxWaitMs'>,
): boolean {
  return (
    waiting.reason === 'concurrency_reservation' &&
    waiting.maxWaitMs != null &&
    waiting.maxWaitMs > 0
  );
}

const DEFAULT_WAITING_COPY: Record<
  RunWaitingReason,
  { summary: string; short: string; detail: string }
> = {
  model_outage: {
    summary: '模型服务暂不可用，排队等待恢复',
    short: '模型服务暂不可用',
    detail:
      '所选模型档案当前处于熔断保护冷却期，系统将在冷却到期后自动探测并恢复执行，累计最长等待 60 分钟。',
  },
  auth_sign_in_busy: {
    summary: RUN_AUTH_SIGN_IN_BUSY_SUMMARY,
    short: '同账号被占用',
    detail: `${RUN_AUTH_SIGN_IN_BUSY_HOLDER}，本任务每 15 秒重试一次；${RUN_AUTH_SIGN_IN_BUSY_CAP_NOTICE}。`,
  },
  exclusive_run: {
    summary: '等待独占登录账号释放',
    short: '等待独占登录账号释放',
    detail:
      '当前登录配置为独占串行模式，另一个会话正在用该账号执行需要登录的任务，它结束后本会话的任务会被领取。',
  },
  concurrency_reservation: {
    summary: '等待并发配额释放',
    short: '等待并发配额释放',
    detail:
      '当前项目或会话并发预约已达上限，待正在运行的任务释放配额后自动继续。',
  },
  browser_slots_full: {
    summary: '浏览器槽位已满，排队等待空闲槽位',
    short: '浏览器槽位已满',
    detail: '平台浏览器并发执行槽位已满，出现空闲浏览器槽位后将自动分配执行。',
  },
  control_slots_full: {
    summary: '控制槽位已满，排队等待规划槽位',
    short: '控制槽位已满',
    detail: '主控规划与收尾槽位已满，待空闲控制槽位释放后自动推进。',
  },
  retry_backoff: {
    summary: '任务重试退避等待中',
    short: '重试退避等待中',
    detail: '上一轮执行遇到瞬态异常，正在按退避策略等待下一次自动重试。',
  },
};

/** Only queued or running runs may display an active waiting indicator. */
export function isRunWaitingEligibleStatus(status: Run['status']): boolean {
  return status === 'queued' || status === 'running';
}

/** Returns the active `RunWaiting` descriptor, or `null` once running normally or settled. */
export function activeRunWaiting(
  run: RunLikeForWaiting | null | undefined,
): RunWaiting | null {
  if (!run || !isRunWaitingEligibleStatus(run.status) || !run.waiting) {
    return null;
  }
  return run.waiting;
}

export function effectiveWaitedMs(
  waiting: Pick<RunWaiting, 'waitedMs' | 'since'>,
  now: Date = new Date(),
): number {
  if (
    typeof waiting.waitedMs === 'number' &&
    Number.isFinite(waiting.waitedMs) &&
    waiting.waitedMs > 0
  ) {
    return Math.max(0, Math.floor(waiting.waitedMs));
  }
  if (waiting.since) {
    const sinceMs = Date.parse(waiting.since);
    if (Number.isFinite(sinceMs)) {
      return Math.max(0, now.getTime() - sinceMs);
    }
  }
  return 0;
}

/** Formats a wait duration in Chinese, keeping 3_600_000 ms explicitly as "60 分钟". */
export function formatWaitDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) {
    return '不足 1 分钟';
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds <= 0) {
    return '不足 1 分钟';
  }
  if (totalSeconds < 60) {
    return `${totalSeconds} 秒`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes <= 60) {
    return `${totalMinutes} 分钟`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return remMinutes > 0 ? `${hours} 小时 ${remMinutes} 分钟` : `${hours} 小时`;
}

/**
 * The breaker cooldown, only while it is still running. An expired cooldown
 * means the breaker is waiting for its recovery probe; never show a past time.
 */
export function activeCooldownUntil(
  waiting: Pick<RunWaiting, 'cooldownUntil'>,
  now: Date = new Date(),
): string | null {
  if (!waiting.cooldownUntil) return null;
  const at = Date.parse(waiting.cooldownUntil);
  return Number.isFinite(at) && at > now.getTime()
    ? waiting.cooldownUntil
    : null;
}

const AWAITING_PROBE_LABEL = '等待探测恢复';

/** Formats a target timestamp as HH:mm:ss on the same local calendar day, or M月D日 HH:mm:ss across days. */
export function formatWaitClockTime(
  iso: string | null | undefined,
  now: Date = new Date(),
): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const clock = date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay
    ? clock
    : `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

export function runWaitingReasonSummary(
  waiting: Pick<RunWaiting, 'reason' | 'summary'>,
): string {
  const trimmed = waiting.summary?.trim();
  if (trimmed) return trimmed;
  return (
    DEFAULT_WAITING_COPY[waiting.reason]?.summary ?? '正在排队等待执行资源'
  );
}

export function runWaitingReasonDetail(
  waiting: Pick<RunWaiting, 'reason' | 'detail'>,
): string {
  const trimmed = waiting.detail?.trim();
  if (trimmed) return trimmed;
  return (
    DEFAULT_WAITING_COPY[waiting.reason]?.detail ??
    '任务正在排队等待所需执行条件就绪，就绪后将自动继续。'
  );
}

/** Ultra-concise label for the narrow left sidebar and workbench top header chip. */
export function formatRunWaitingShortText(
  run: RunLikeForWaiting | null | undefined,
  now: Date = new Date(),
): string | null {
  const waiting = activeRunWaiting(run);
  if (!waiting) return null;
  const fallback = DEFAULT_WAITING_COPY[waiting.reason];
  const short = fallback?.short ?? runWaitingReasonSummary(waiting);
  if (waiting.reason === 'model_outage') {
    const cooldown = formatWaitClockTime(
      activeCooldownUntil(waiting, now),
      now,
    );
    return cooldown
      ? `${short}（冷却至 ${cooldown}）`
      : `${short}（${AWAITING_PROBE_LABEL}）`;
  }
  const waitedMs = effectiveWaitedMs(waiting, now);
  if (waiting.reason === 'auth_sign_in_busy') {
    if (waitedMs >= 60_000) {
      return `${short}（已累计等 ${formatWaitDuration(waitedMs)}）`;
    }
    const deadline = formatWaitClockTime(waiting.deadlineAt, now);
    return deadline ? `${short}（最多等至 ${deadline}）` : short;
  }
  if (waiting.reason === 'retry_backoff') {
    return waitedMs >= 60_000
      ? `${short}（本次退避 ${formatWaitDuration(waitedMs)}）`
      : short;
  }
  return waitedMs >= 60_000
    ? `${short}（${isWriteHold(waiting) ? '已等' : '已排队'} ${formatWaitDuration(waitedMs)}）`
    : short;
}

/** Concise Chinese waiting summary for session list rows (`SessionsPage`). */
export function formatRunWaitingListText(
  run: RunLikeForWaiting | null | undefined,
  now: Date = new Date(),
): string | null {
  const waiting = activeRunWaiting(run);
  if (!waiting) return null;

  const waitedMs = effectiveWaitedMs(waiting, now);
  if (waiting.reason === 'model_outage') {
    const rawSummary = waiting.summary?.trim() ?? '';
    const base =
      !rawSummary || rawSummary.startsWith('模型服务暂不可用')
        ? '模型服务暂不可用'
        : rawSummary;
    const cooldown = formatWaitClockTime(
      activeCooldownUntil(waiting, now),
      now,
    );
    const limit = formatWaitDuration(
      waiting.maxWaitMs ?? RUN_MODEL_OUTAGE_MAX_WAIT_MS,
    );
    const parts = [
      cooldown ? `冷却至 ${cooldown}` : AWAITING_PROBE_LABEL,
      `已等 ${formatWaitDuration(waitedMs)} / 上限 ${limit}`,
    ];
    return `等待原因：${base}（${parts.join(' · ')}）`;
  }

  const summary = runWaitingReasonSummary(waiting);
  if (waiting.reason === 'auth_sign_in_busy') {
    const nextTry = formatWaitClockTime(waiting.availableAt, now);
    const limit = formatWaitDuration(
      waiting.maxWaitMs != null && waiting.maxWaitMs > 0
        ? waiting.maxWaitMs
        : RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
    );
    const deadline = formatWaitClockTime(waiting.deadlineAt, now);
    const metaParts: string[] = [];
    if (nextTry) {
      metaParts.push(`预计 ${nextTry} 重试`);
    }
    metaParts.push(
      authBusySinceKnown(waiting)
        ? `已累计等 ${formatWaitDuration(waitedMs)} / 上限 ${limit}`
        : `上限 ${limit}`,
    );
    if (deadline) {
      metaParts.push(`最多等至 ${deadline}`);
    }
    return `等待原因：${summary}（${metaParts.join(' · ')}）`;
  }

  const isBackoff = runWaitingDurationKind(waiting.reason) === 'backoff';
  const durationPrefix = isBackoff
    ? '本次退避已等'
    : isWriteHold(waiting)
      ? '已等'
      : '已排队';
  const nextTry =
    waiting.reason === 'retry_backoff'
      ? formatWaitClockTime(waiting.availableAt, now)
      : '';
  const maxLimit =
    waiting.maxWaitMs != null && waiting.maxWaitMs > 0
      ? formatWaitDuration(waiting.maxWaitMs)
      : '';
  const deadline = formatWaitClockTime(waiting.deadlineAt, now);
  const metaParts: string[] = [];
  if (nextTry) {
    metaParts.push(`预计 ${nextTry} 重试`);
  }
  if (maxLimit) {
    metaParts.push(
      `${durationPrefix} ${formatWaitDuration(waitedMs)} / 上限 ${maxLimit}`,
    );
  } else if (waitedMs > 0) {
    metaParts.push(`${durationPrefix} ${formatWaitDuration(waitedMs)}`);
  }
  if (deadline) {
    metaParts.push(`最多等至 ${deadline}`);
  }

  return metaParts.length > 0
    ? `等待原因：${summary}（${metaParts.join(' · ')}）`
    : `等待原因：${summary}`;
}

/** Full structured waiting view for `WorkbenchPage` banner and `SessionTimeline`. */
export function describeRunWaitingDetail(
  run: RunLikeForWaiting | null | undefined,
  now: Date = new Date(),
): RunWaitingDetailView | null {
  const waiting = activeRunWaiting(run);
  if (!waiting) return null;

  const summary = runWaitingReasonSummary(waiting);
  const description = runWaitingReasonDetail(waiting);
  const waitedMs = effectiveWaitedMs(waiting, now);
  const waitedLabel = formatWaitDuration(waitedMs);
  const shortLabel = DEFAULT_WAITING_COPY[waiting.reason]?.short ?? summary;
  const metrics: RunWaitingMetric[] = [];

  if (waiting.reason === 'model_outage') {
    const cooldown = formatWaitClockTime(
      activeCooldownUntil(waiting, now),
      now,
    );
    const availableAt = formatWaitClockTime(waiting.availableAt, now);
    const deadline = formatWaitClockTime(waiting.deadlineAt, now);
    const limit = formatWaitDuration(
      waiting.maxWaitMs ?? RUN_MODEL_OUTAGE_MAX_WAIT_MS,
    );

    if (cooldown) {
      metrics.push({ label: '熔断冷却到期', value: cooldown });
    } else {
      metrics.push({ label: '熔断状态', value: AWAITING_PROBE_LABEL });
      if (availableAt) {
        metrics.push({ label: '下次探测时间', value: availableAt });
      }
    }
    metrics.push({
      label: '已等待 / 上限',
      value: `${waitedLabel} / 最长 ${limit}`,
    });
    if (deadline) {
      metrics.push({ label: '超时截止时间', value: deadline });
    }

    const timelineParts = [
      cooldown ? `冷却至 ${cooldown}` : AWAITING_PROBE_LABEL,
      `已等 ${waitedLabel} / 上限 ${limit}`,
    ];

    return {
      reason: waiting.reason,
      tone: 'warning',
      shortLabel,
      headline: `当前等待原因：${summary}`,
      description,
      timelineLine: `模型服务暂不可用（${timelineParts.join(' · ')}）`,
      metrics,
    };
  }

  if (waiting.reason === 'auth_sign_in_busy') {
    const availableAt = formatWaitClockTime(waiting.availableAt, now);
    const deadline = formatWaitClockTime(waiting.deadlineAt, now);
    const limit = formatWaitDuration(
      waiting.maxWaitMs != null && waiting.maxWaitMs > 0
        ? waiting.maxWaitMs
        : RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
    );

    const sinceKnown = authBusySinceKnown(waiting);
    metrics.push({
      label: '累计等待 / 上限',
      value: `${sinceKnown ? waitedLabel : '未知'} / 最长 ${limit}`,
    });
    if (availableAt) {
      metrics.push({ label: '预计下次重试', value: availableAt });
    }
    if (deadline) {
      metrics.push({ label: '最多等到', value: deadline });
    }

    const timelineParts: string[] = [];
    if (availableAt) {
      timelineParts.push(`预计 ${availableAt} 重试`);
    }
    timelineParts.push(
      sinceKnown ? `已累计等 ${waitedLabel} / 上限 ${limit}` : `上限 ${limit}`,
    );
    if (deadline) {
      timelineParts.push(`最多等至 ${deadline}`);
    }

    return {
      reason: waiting.reason,
      tone: 'warning',
      shortLabel,
      headline: `当前等待原因：${summary}`,
      description,
      timelineLine: `${summary}（${timelineParts.join(' · ')}）`,
      metrics,
    };
  }

  const isBackoff = runWaitingDurationKind(waiting.reason) === 'backoff';
  const writeHold = isWriteHold(waiting);
  metrics.push({
    label: isBackoff ? '本次退避时长' : writeHold ? '已等待时长' : '已排队时长',
    value: waitedLabel,
  });
  const availableAt = formatWaitClockTime(waiting.availableAt, now);
  if (availableAt) {
    metrics.push({
      label:
        waiting.reason === 'retry_backoff' ? '预计下次重试' : '预计可认领时间',
      value: availableAt,
    });
  }
  if (waiting.maxWaitMs != null && waiting.maxWaitMs > 0) {
    metrics.push({
      label: '最长等待上限',
      value: formatWaitDuration(waiting.maxWaitMs),
    });
  }
  const deadline = formatWaitClockTime(waiting.deadlineAt, now);
  if (deadline) {
    metrics.push({ label: '超时截止时间', value: deadline });
  }

  let timelineSuffix = '';
  if (isBackoff) {
    const backoffParts: string[] = [];
    if (availableAt) {
      backoffParts.push(`预计 ${availableAt} 重试`);
    }
    if (waitedMs > 0) {
      backoffParts.push(`本次退避已等 ${waitedLabel}`);
    }
    if (backoffParts.length > 0) {
      timelineSuffix = `（${backoffParts.join(' · ')}）`;
    }
  } else if (waitedMs > 0) {
    timelineSuffix = `（${writeHold ? '已等' : '已排队'} ${waitedLabel}）`;
  }

  return {
    reason: waiting.reason,
    tone:
      waiting.reason === 'exclusive_run' || waiting.reason === 'retry_backoff'
        ? 'warning'
        : 'info',
    shortLabel,
    headline: `当前等待原因：${summary}`,
    description,
    timelineLine: `${summary}${timelineSuffix}`,
    metrics,
  };
}

// ---- Startup model-outage notice store for newly created runs ----------------

const recordedStartupNotices = new Map<string, string>();
const dismissedStartupNotices = new Set<string>();
const startupNoticeListeners = new Set<() => void>();

function notifyStartupNoticeListeners(): void {
  for (const listener of startupNoticeListeners) {
    listener();
  }
}

export function subscribeRunStartupNotices(listener: () => void): () => void {
  startupNoticeListeners.add(listener);
  return () => {
    startupNoticeListeners.delete(listener);
  };
}

/**
 * Extracts the model-outage startup notice from a run creation response.
 * Only non-terminal runs carrying `startupNotice` or `waiting.reason === 'model_outage'`
 * trigger the creation notice.
 */
export function resolveCreatedRunStartupNotice(
  run: RunLikeForWaiting | null | undefined,
): string | null {
  if (!run) return null;
  if (
    run.status === 'completed' ||
    run.status === 'cancelled' ||
    run.status === 'failed' ||
    run.status === 'cancelling'
  ) {
    return null;
  }
  const explicit =
    typeof run.startupNotice === 'string' ? run.startupNotice.trim() : '';
  if (explicit) return explicit;
  if (run.waiting?.reason === 'model_outage') {
    return MODEL_OUTAGE_STARTUP_NOTICE;
  }
  return null;
}

/** Records a startup notice returned by any run-creation endpoint (`createRun`, `continueRun`, `createRegressionRun`, `retestFinding`, `runScheduleNow`). */
export function recordRunStartupNotice(
  run: (RunLikeForWaiting & { id: string }) | null | undefined,
): string | null {
  if (!run?.id) return null;
  const notice = resolveCreatedRunStartupNotice(run);
  if (!notice) return null;
  dismissedStartupNotices.delete(run.id);
  recordedStartupNotices.set(run.id, notice);
  notifyStartupNoticeListeners();
  return notice;
}

export function getRecordedRunStartupNotice(
  runId: string | null | undefined,
): string | null {
  if (!runId || dismissedStartupNotices.has(runId)) return null;
  return recordedStartupNotices.get(runId) ?? null;
}

export function dismissRunStartupNotice(
  runId: string | null | undefined,
): void {
  if (!runId) return;
  const changed =
    !dismissedStartupNotices.has(runId) || recordedStartupNotices.delete(runId);
  dismissedStartupNotices.add(runId);
  if (changed) notifyStartupNoticeListeners();
}

export function clearRunStartupNotice(runId: string | null | undefined): void {
  if (!runId) return;
  if (recordedStartupNotices.delete(runId)) {
    notifyStartupNoticeListeners();
  }
}

/** Resets all in-memory startup notices (intended for unit test isolation). */
export function clearAllRunStartupNotices(): void {
  recordedStartupNotices.clear();
  dismissedStartupNotices.clear();
  notifyStartupNoticeListeners();
}

/**
 * Resolves whether the prominent startup outage banner should be displayed
 * on the session workbench for `runId`.
 */
export function resolveActiveRunStartupNotice(
  runId: string | null | undefined,
  run: RunLikeForWaiting | null | undefined,
): string | null {
  const targetId = runId || run?.id || null;
  if (targetId && dismissedStartupNotices.has(targetId)) {
    return null;
  }

  if (run && (!targetId || !run.id || run.id === targetId)) {
    if (!isRunWaitingEligibleStatus(run.status)) {
      return null;
    }
    const explicit =
      typeof run.startupNotice === 'string' ? run.startupNotice.trim() : '';
    if (explicit) return explicit;
    // `preflight` is an HTTP reachability probe exempt from `modelCircuitHoldSql`;
    // keep the recorded creation notice visible until a model-bearing phase
    // confirms `waiting === null` (breaker recovered).
    if (run.waiting === null && run.phase !== 'preflight') {
      return null;
    }
  }

  return targetId ? (recordedStartupNotices.get(targetId) ?? null) : null;
}
