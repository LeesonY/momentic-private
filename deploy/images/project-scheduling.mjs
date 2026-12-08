export function claimOfferCount(hasClaimableJobs, capacity) {
  return hasClaimableJobs && Number.isSafeInteger(capacity) && capacity > 0
    ? capacity
    : 0;
}

export function claimableProjectOffers(projectRows, capacity, round) {
  const projects = projectRows
    .filter((project) => project.has_claimable)
    .map((project) => project.id);
  return projectOffers(
    projects,
    claimOfferCount(projects.length > 0, capacity),
    round,
  );
}

const ACTIVE_PROJECTS_SQL =
  "SELECT id FROM projects WHERE status='active' ORDER BY id";

function activeProjectRows(db, actor, hasClaimable) {
  return db.actor(actor, async (client) =>
    (await client.query(ACTIVE_PROJECTS_SQL)).rows.map((row) => ({
      id: row.id,
      has_claimable: hasClaimable,
    })),
  );
}

/**
 * Active projects, each marked has_claimable when claimCandidateSql (the
 * same predicate Coordinator.claim's claimTask uses) finds due work for it.
 * probe=false skips the scan (no capacity to offer, so nothing is claimable).
 * The probe is advisory: if it fails, offer every active project as before
 * rather than stall all claims on one bad row.
 */
export async function readClaimableProjectRows(
  db,
  actor,
  claimCandidateSql,
  { platformSlots, projectSlots, controlSlots },
  { probe = true, onProbeError } = {},
) {
  if (!probe) return activeProjectRows(db, actor, false);
  try {
    return await probeClaimableProjectRows(db, actor, claimCandidateSql, [
      platformSlots,
      projectSlots,
      controlSlots,
    ]);
  } catch (error) {
    onProbeError?.(error);
    return activeProjectRows(db, actor, true);
  }
}

function probeClaimableProjectRows(db, actor, claimCandidateSql, limits) {
  return db.actor(
    actor,
    async (client) =>
      (
        await client.query(
          `WITH active_projects AS MATERIALIZED (
           SELECT id,deleted_at FROM projects WHERE status='active'
         ), slot_counts AS MATERIALIZED (
           SELECT
             count(*) FILTER (WHERE j.role NOT IN ('coordinator','finalizer'))::integer AS global_browser,
             count(*) FILTER (WHERE j.role IN ('coordinator','finalizer'))::integer AS global_control
           FROM budget_reservations b
           JOIN jobs j ON j.project_id=b.project_id AND j.run_id=b.run_id AND j.id=b.task_id
           WHERE b.kind='concurrency' AND b.status='reserved' AND j.status='running'
         )
         SELECT p.id,
                CASE WHEN p.deleted_at IS NULL THEN EXISTS (
                  SELECT 1
                  FROM jobs j
                  JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
                  WHERE ${claimCandidateSql}
                ) ELSE false END AS has_claimable
         FROM active_projects p
         ORDER BY p.id`,
          limits,
        )
      ).rows,
  );
}

// Order offers, not jobs: the database lease claim remains authoritative.
export function projectOffers(projects, capacity, round) {
  if (!Number.isSafeInteger(capacity) || capacity < 0 || !projects.length)
    return [];
  const first = round % projects.length;
  return Array.from(
    { length: capacity },
    (_, i) => projects[(first + i) % projects.length],
  );
}
