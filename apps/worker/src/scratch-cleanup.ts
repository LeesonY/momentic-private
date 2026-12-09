import { lstat, opendir, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

/**
 * Default retention threshold for orphan per-task scratch directories left
 * behind after an abrupt crash or SIGKILL. Long enough to stay well clear of
 * active leases while reclaiming tmpfs space before it fills.
 */
export const DEFAULT_ORPHAN_SCRATCH_TTL_MS = 2 * 60 * 60 * 1000;

const TASK_SCRATCH_DIR_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const activeScratchTaskCounts = new Map<string, number>();

/**
 * Track an in-flight task's scratch directory name in this worker process so
 * periodic orphan cleanup never deletes an active task directory even if the
 * task outlives the configured TTL.
 */
export function trackActiveScratchTask(taskId: string): () => void {
  const key = taskId.toLowerCase();
  activeScratchTaskCounts.set(key, (activeScratchTaskCounts.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = activeScratchTaskCounts.get(key) ?? 0;
    if (count <= 1) activeScratchTaskCounts.delete(key);
    else activeScratchTaskCounts.set(key, count - 1);
  };
}

export function resolveOrphanScratchTtlMs(
  raw: string | undefined = process.env.SCRATCH_ORPHAN_TTL_MS,
): number {
  if (typeof raw !== 'string' || !raw.trim()) {
    return DEFAULT_ORPHAN_SCRATCH_TTL_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_ORPHAN_SCRATCH_TTL_MS;
}

export interface PruneOrphanScratchOptions {
  root?: string;
  ttlMs?: number;
  nowMs?: number;
  activeTaskIds?: ReadonlySet<string>;
  ignoreProcessActiveTasks?: boolean;
  maxExamined?: number;
  maxRemoved?: number;
}

/**
 * Bounded cleanup of expired orphan `<taskId>` directories under the worker's
 * scratch root. Only deletes real UUID subdirectories older than `ttlMs` that
 * are not active; never touches the root directory, dotfiles (HOME), readiness
 * markers, `liveFrames`/`live-frames`, regular files, or symlinks.
 */
export async function pruneOrphanScratchDirs(
  options: PruneOrphanScratchOptions = {},
): Promise<{ examined: number; removed: number }> {
  const root = resolve(options.root ?? '/var/localqa/scratch');
  const ttlMs =
    typeof options.ttlMs === 'number' &&
    Number.isFinite(options.ttlMs) &&
    options.ttlMs > 0
      ? options.ttlMs
      : resolveOrphanScratchTtlMs();
  const nowMs = options.nowMs ?? Date.now();
  const maxExamined = options.maxExamined ?? 512;
  const maxRemoved = options.maxRemoved ?? 64;
  const activeLower = options.activeTaskIds
    ? new Set(Array.from(options.activeTaskIds, (id) => id.toLowerCase()))
    : null;

  let examined = 0;
  let removed = 0;
  const dir = await opendir(root).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  });
  if (!dir) return { examined, removed };

  for await (const entry of dir) {
    if (examined >= maxExamined || removed >= maxRemoved) break;
    examined++;
    if (!entry.isDirectory()) continue;
    if (!TASK_SCRATCH_DIR_NAME.test(entry.name)) continue;
    const key = entry.name.toLowerCase();
    if (activeLower?.has(key)) continue;
    if (!options.ignoreProcessActiveTasks && activeScratchTaskCounts.has(key)) {
      continue;
    }
    const target = resolve(root, entry.name);
    if (target === root || !target.startsWith(`${root}${sep}`)) continue;
    try {
      const stat = await lstat(target);
      if (!stat.isDirectory() || nowMs - stat.mtimeMs < ttlMs) continue;
      await rm(target, { recursive: true, force: true });
      removed++;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue;
      // Skip individual permission/IO failures so one stuck entry never blocks
      // reclaiming the remaining orphan directories.
    }
  }
  return { examined, removed };
}
