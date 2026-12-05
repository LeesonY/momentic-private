import type { Task } from '@localqa/contracts';

export function plannerRetryMessage(tasks: readonly Task[]): string | null {
  const retry = tasks
    .filter(
      (task) =>
        task.role === 'coordinator' &&
        task.summary === 'plan' &&
        task.attempt > 1 &&
        ['queued', 'running'].includes(task.status),
    )
    .sort((left, right) => right.attempt - left.attempt)[0];
  if (!retry) return null;
  return retry.status === 'queued'
    ? `主 AI 正在等待重试规划（第 ${retry.attempt} 次）`
    : `主 AI 正在重试规划（第 ${retry.attempt} 次）`;
}

export function selectedWorkbenchRunId(
  routeRunId: string | undefined,
  firstRunId?: string,
): string {
  return routeRunId?.trim() || firstRunId || '';
}

export function isSelectedRecentRun(
  currentRoute: string,
  routeRunId: string | undefined,
  runId: string,
): boolean {
  return currentRoute === 'workbench' && routeRunId === runId;
}

export function workbenchComposerControls(
  active: boolean,
  hasMessage: boolean,
): { showStop: boolean; showSend: boolean } {
  return { showStop: active, showSend: !active || hasMessage };
}

export function isUnauthenticatedApiError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; code?: unknown };
  return candidate.status === 401 || candidate.code === 'UNAUTHENTICATED';
}

export function loginSessionExpiredNotice(
  routeParams: Record<string, string>,
): string | null {
  return routeParams['sessionExpired'] === '1'
    ? '登录状态已过期，请重新登录后继续。'
    : null;
}
