import { randomUUID } from 'node:crypto';
import { parseContract } from '@localqa/contracts';
import type { Finding, FindingRetestRecord } from '@localqa/contracts';
import { StorageError, authorize, runDTO } from '@localqa/storage';
import { requireAuth } from '../auth.js';
import type { Router } from '../router.js';
import type { RequestContext } from '../types.js';
import { tx } from '../tx.js';
import { startTrustedSmokeRun } from './runs.js';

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
      const findingId = ctx.params.findingId!;
      const source = await tx(ctx.api, ctx.actor!, async (client) => {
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
             WHERE f.id=$1`,
            [findingId],
          )
        ).rows[0];
        if (!row) throw new StorageError('NOT_FOUND');
        await authorize(client, row.project_id, 'run');
        return {
          row,
          finding: parseContract('Finding', row.document) as Finding,
          run: await runDTO(client, row.project_id, row.run_id),
        };
      });
      const { row, finding, run } = source;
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
        const rows = (
          await client.query<{
            run_id: string;
            title: string | null;
            status: string;
            created_at: Date;
            retest: Record<string, unknown> | null;
          }>(
            `SELECT r.id AS run_id, s.document->>'title' AS title, r.status, r.created_at,
                    (SELECT e FROM jsonb_array_elements(COALESCE(s.document->'retests','[]'::jsonb)) e
                     WHERE e->>'findingId'=$2 LIMIT 1) AS retest
             FROM runs r LEFT JOIN run_sessions s ON s.project_id=r.project_id AND s.run_id=r.id
             WHERE r.project_id=$1 AND run_visible(r.project_id,r.id)
               AND (r.effective_config->'retestFindingIds' ? $2
                 OR s.document->'retests' @> jsonb_build_array(jsonb_build_object('findingId',$2::text)))
             ORDER BY r.created_at DESC LIMIT 50`,
            [row.project_id, findingId],
          )
        ).rows;
        return rows.map((item): FindingRetestRecord => ({
          runId: item.run_id,
          runTitle: item.title ? item.title.slice(0, 200) : null,
          runStatus: item.status,
          createdAt: item.created_at.toISOString(),
          outcome: retestOutcome(
            item.retest?.['outcome'] as
              FindingRetestRecord['outcome'] | undefined,
            item.status,
            typeof item.retest?.['caseId'] === 'string',
          ),
          caseId: (item.retest?.['caseId'] as string | null) ?? null,
          recurrenceFindingId:
            (item.retest?.['recurrenceFindingId'] as string | null) ?? null,
        }));
      });
      ctx.res.statusCode = 200;
      return parseContract('FindingRetestPage', { items });
    },
  );
}
