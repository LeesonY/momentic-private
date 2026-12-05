import { randomUUID } from 'node:crypto';
import { parseContract } from '@localqa/contracts';
import type { FindingRetestRecord } from '@localqa/contracts';
import { isConclusiveRetest, projectRetestResult } from '@localqa/report';
import {
  StorageError,
  authorize,
  readCaseWriteHolds,
  resolveFindingGroups,
  runDTO,
  runDTOs,
} from '@localqa/storage';
import { requireAuth } from '../auth.js';
import type { Router } from '../router.js';
import type { RequestContext } from '../types.js';
import { tx } from '../tx.js';
import { assertRetestAdmission, startTrustedSmokeRun } from './runs.js';

/** A retest session is small: one case per named problem, a page or two. */
const RETEST_BUDGET = {
  maxCases: 3,
  maxPages: 2,
  maxActiveSeconds: 1800,
  concurrency: 2,
};

/**
 * A retest's outcome as a reader should see it. A run that has ended leaves
 * nothing in progress: a retest it never decided (cancelled, failed, or a
 * session that kept "pending") is inconclusive when its case was dispatched,
 * and not run otherwise.
 */
export function retestOutcome(
  stored: FindingRetestRecord['outcome'] | undefined,
  runStatus: string,
  dispatched: boolean,
): FindingRetestRecord['outcome'] {
  const ended = ['completed', 'failed', 'cancelled'].includes(runStatus);
  if (stored && !(ended && stored === 'pending')) return stored;
  if (!ended) return 'pending';
  return dispatched ? 'inconclusive' : 'not_run';
}

/**
 * The model a retest runs with: the one named in the request, else the
 * reporting run's coordinator model. A retest outlives its run's model often
 * enough (a channel out of quota, a retired profile) that the caller must be
 * able to name another; the grant check on run creation still applies.
 */
export function retestModelProfileId(
  body: unknown,
  original: string | undefined,
): string | undefined {
  if (body === undefined) return original;
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new StorageError(
      'VALIDATION_ERROR',
      '复测请求体必须是包含 modelProfileId 的对象',
    );
  const named = (body as Record<string, unknown>)['modelProfileId'];
  if (named === undefined) return original;
  if (
    typeof named !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      named,
    )
  )
    throw new StorageError('VALIDATION_ERROR', 'modelProfileId 必须是 UUID');
  return named;
}

export function registerRetestRoutes(router: Router): void {
  // Start a small session that re-checks one finding, whatever its state,
  // with the environment, sign-in and models of the run that reported it.
  router.post(
    '/api/v1/findings/{findingId}/retest',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const requestedId = ctx.params.findingId!;
      const source = await tx(ctx.api, ctx.actor!, async (client) => {
        const requested = (
          await client.query<{ project_id: string; run_id: string }>(
            'SELECT project_id,run_id FROM findings WHERE id=$1',
            [requestedId],
          )
        ).rows[0];
        if (!requested) throw new StorageError('NOT_FOUND');
        await authorize(client, requested.project_id, 'run');
        const group = (
          await resolveFindingGroups(client, requested.project_id, [
            requestedId,
          ])
        ).get(requestedId.toLowerCase());
        if (!group) throw new StorageError('NOT_FOUND');

        // Retest the retained Finding, not its obsolete alias. The source
        // must still be visible and belong to the exact authorized run.
        const row = (
          await client.query<{
            project_id: string;
            run_id: string;
            document: unknown;
            environment_id: string | null;
            auth_profile_id: string | null;
          }>(
            `SELECT f.project_id,f.run_id,f.document,r.environment_id,r.auth_profile_id
             FROM findings f JOIN runs r ON r.project_id=f.project_id AND r.id=f.run_id
             WHERE f.id=$1 AND f.project_id=$2 AND f.run_id=$3`,
            [group.findingId, requested.project_id, requested.run_id],
          )
        ).rows[0];
        if (!row) throw new StorageError('NOT_FOUND');
        const finding = parseContract('Finding', row.document);
        const run = await runDTO(client, row.project_id, row.run_id);
        await assertRetestAdmission(client, run, [group.findingId]);
        return { row, finding, run, findingId: group.findingId };
      });
      const { row, finding, run, findingId } = source;
      const config = run.effectiveConfig;
      const modelProfileId = retestModelProfileId(
        ctx.body,
        config.models?.coordinator?.profileId,
      );
      const steps = finding.reproSteps
        .slice(0, 8)
        .map((step, i) => `${i + 1}. ${step}`)
        .join('\n');
      const body = {
        projectId: row.project_id,
        targetUrl: run.targetUrl,
        brief: [
          `只复测这一个之前报告过的问题，确认它现在还能不能复现：${finding.title}`,
          `当时的实际表现：${finding.actual}`,
          `期望：${finding.expected}`,
          ...(steps ? ['当时的复现步骤：', steps] : []),
        ]
          .join('\n')
          .slice(0, 4000),
        taskIntent: 'reproduce',
        ...(row.environment_id ? { environmentId: row.environment_id } : {}),
        ...(row.auth_profile_id ? { authProfileId: row.auth_profile_id } : {}),
        ...(modelProfileId ? { modelProfileId } : {}),
        actionPolicy: config.actionPolicy,
        ...(config.actionPolicy === 'approved_workflows' && config.writeScope
          ? { writeScope: config.writeScope }
          : {}),
        budget: RETEST_BUDGET,
        retestFindingIds: [findingId],
      };
      return startTrustedSmokeRun({
        ...ctx,
        headers: {
          ...ctx.headers,
          'idempotency-key': `retest:${findingId}:${randomUUID()}`,
        },
        body,
      });
    },
  );

  // Every session that re-checked (or was asked to re-check) a finding.
  router.get(
    '/api/v1/findings/{findingId}/retests',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const findingId = ctx.params.findingId!;
      const items = await tx(ctx.api, ctx.actor!, async (client) => {
        const row = (
          await client.query<{ project_id: string }>(
            'SELECT project_id FROM findings WHERE id=$1',
            [findingId],
          )
        ).rows[0];
        if (!row) throw new StorageError('NOT_FOUND');
        const group = (
          await resolveFindingGroups(client, row.project_id, [findingId])
        ).get(findingId.toLowerCase());
        if (!group) throw new StorageError('NOT_FOUND');
        // Include persisted references to any member of the same-run group.
        // A run may contain old canonical and alias entries: prefer one that
        // was actually assigned a case, then the retained Finding's entry.
        const groupIds = [...new Set([group.findingId, ...group.memberIds])];
        const rows = (
          await client.query<{
            run_id: string;
            title: string | null;
            status: string;
            created_at: Date;
            retest: Record<string, unknown> | null;
          }>(
            `SELECT r.id AS run_id, s.document->>'title' AS title, r.status, r.created_at,
                    (SELECT e FROM jsonb_array_elements(COALESCE(s.document->'retests','[]'::jsonb))
                       WITH ORDINALITY AS entries(e,idx)
                     WHERE lower(e->>'findingId')=ANY($2::text[])
                     ORDER BY (e->>'caseId' IS NULL),array_position($2::text[],lower(e->>'findingId')),idx LIMIT 1) AS retest
             FROM runs r LEFT JOIN run_sessions s ON s.project_id=r.project_id AND s.run_id=r.id
             WHERE r.project_id=$1 AND run_visible(r.project_id,r.id)
               AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(r.effective_config->'retestFindingIds','[]'::jsonb)) AS requested(id)
                            WHERE lower(requested.id)=ANY($2::text[]))
                 OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(s.document->'retests','[]'::jsonb)) e
                            WHERE lower(e->>'findingId')=ANY($2::text[])))
             ORDER BY r.created_at DESC, r.id DESC LIMIT 50`,
            [row.project_id, groupIds],
          )
        ).rows;
        // A read-only retest can inspect the source, but its exact linked
        // write still matters to an asserted conclusion. Unrelated cases and
        // later retest peers do not belong to this historical report.
        const decidedRunIds = rows
          .filter(
            (item) =>
              isConclusiveRetest(item.retest?.['outcome']) &&
              typeof item.retest?.['caseId'] === 'string',
          )
          .map((item) => item.run_id);
        const runs = decidedRunIds.length
          ? await runDTOs(client, row.project_id, decidedRunIds)
          : [];
        const runsById = new Map(runs.map((run) => [run.id, run]));
        const projected: FindingRetestRecord[] = [];
        for (const item of rows) {
          const caseId = (item.retest?.['caseId'] as string | null) ?? null;
          const run = runsById.get(item.run_id);
          const hold =
            run && caseId
              ? (await readCaseWriteHolds(client, run, [caseId], 'report')).get(
                  caseId.toLowerCase(),
                )
              : undefined;
          const result = projectRetestResult(
            {
              outcome: retestOutcome(
                item.retest?.['outcome'] as
                  FindingRetestRecord['outcome'] | undefined,
                item.status,
                typeof item.retest?.['caseId'] === 'string',
              ),
              recurrenceFindingId:
                (item.retest?.['recurrenceFindingId'] as string | null) ?? null,
            },
            hold,
          );
          projected.push({
            runId: item.run_id,
            runTitle: item.title ? item.title.slice(0, 200) : null,
            runStatus: item.status,
            createdAt: item.created_at.toISOString(),
            outcome: result.outcome,
            caseId,
            recurrenceFindingId: result.recurrenceFindingId ?? null,
          });
        }
        return projected;
      });
      ctx.res.statusCode = 200;
      return parseContract('FindingRetestPage', { items });
    },
  );
}
