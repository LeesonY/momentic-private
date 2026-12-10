import { randomUUID, createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import {
  ReportBuilder,
  LocalVolumeArtifactStore,
  ExportService,
  validateEvidenceReferences,
  assessReplayDegradation,
  resolveCleanupStatus,
  projectReportCases,
  readReportSession,
  REPORT_WARNING_LIMIT,
  type ArtifactStorageBackend,
  type PreparedZipExport,
} from '@localqa/report';
import { parseContract, getApiValidator } from '@localqa/contracts';
import type {
  CaseRecord,
  Task,
  RunEvent,
  Finding,
  Export,
  Artifact,
  Reproduction,
  ModelUsage,
  TaskRecording,
} from '@localqa/contracts';
import {
  StorageError,
  authorize,
  hashToken,
  hashPayload,
  newToken,
  appendEvent,
  audit,
  runDTO,
} from '@localqa/storage';
import { distinctGaps, REPLAY_ASSET_MEDIA_TYPES } from '@localqa/orchestrator';
import { requireAuth } from '../auth.js';
import { ApiError } from '../errors.js';
import {
  buildTriageKnowledgeDraft,
  hasKnowledgeForFinding,
} from '../knowledgeSuggestions.js';
import { parsePagination, paginate, type Router } from '../router.js';
import {
  PROJECT_FINDING_STATES,
  projectFindingCounts,
  projectFindingRows,
} from '../projectFindings.js';
import type { RequestContext } from '../types.js';

const EXPORT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Wraps LocalVolumeArtifactStore so evidence existence checks and large file
 * reads during export run through fs/promises rather than existsSync.
 */
function createAsyncExportArtifactStore(root: string): ArtifactStorageBackend {
  const base = new LocalVolumeArtifactStore(root);
  const resolvedRoot = base.root;
  const rootPrefix = resolvedRoot.endsWith(sep)
    ? resolvedRoot
    : `${resolvedRoot}${sep}`;
  const resolveArtifactPath = (
    projectId: string,
    runId: string,
    artifactId: string,
  ): string => {
    for (const id of [projectId, runId, artifactId]) {
      if (!id || !EXPORT_UUID_REGEX.test(id))
        throw new StorageError('VALIDATION_ERROR');
    }
    const runDir = resolve(resolvedRoot, projectId, runId);
    const filePath = resolve(runDir, artifactId);
    if (
      !runDir.startsWith(rootPrefix) ||
      !filePath.startsWith(`${runDir}${sep}`)
    ) {
      throw new StorageError('VALIDATION_ERROR');
    }
    return filePath;
  };
  return {
    checksum: (data) => base.checksum(data),
    put: (metadata, data) => base.put(metadata, data),
    delete: (projectId, runId, artifactId) =>
      base.delete(projectId, runId, artifactId),
    getRunTotalBytes: (projectId, runId) =>
      base.getRunTotalBytes(projectId, runId),
    async exists(projectId, runId, artifactId) {
      const filePath = resolveArtifactPath(projectId, runId, artifactId);
      try {
        await access(filePath);
        return true;
      } catch {
        return false;
      }
    },
    async get(projectId, runId, artifactId) {
      const filePath = resolveArtifactPath(projectId, runId, artifactId);
      try {
        return await readFile(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new StorageError('NOT_FOUND');
        }
        throw error;
      }
    },
  };
}

/** One line per kind of model failure, for a reader of the report. */
function modelFailureWarnings(
  diagnostics: readonly Record<string, unknown>[],
): string[] {
  return [
    ...new Set(
      diagnostics.flatMap((diagnostic): string[] => {
        const code = diagnostic['errorCode'];
        if (code === 'MODEL_TIMEOUT') {
          const timeout = diagnostic['timeoutMs'];
          const seconds =
            typeof timeout === 'number' &&
            Number.isFinite(timeout) &&
            timeout > 0
              ? ` ${timeout / 1000} 秒`
              : '';
          return [
            `MODEL_TIMEOUT：模型请求超过${seconds}响应等待上限，请稍后重试或检查服务商响应速度。`,
          ];
        }
        if (code === 'SERVICE_UNAVAILABLE')
          return [
            'SERVICE_UNAVAILABLE：模型服务未能完成响应，请检查服务商连接状态。',
          ];
        if (code === 'RATE_LIMITED')
          return [
            'RATE_LIMITED：模型服务商返回 HTTP 429，渠道繁忙或请求受到限流，请稍后重试或检查服务商并发额度。',
          ];
        if (code === 'MODEL_NOT_CONFIGURED')
          return [
            'MODEL_NOT_CONFIGURED：模型服务商拒绝认证，请检查 API Key 和模型权限。',
          ];
        if (code === 'MODEL_BILLING_REQUIRED')
          return ['MODEL_BILLING_REQUIRED：模型服务商提示余额或计费异常。'];
        return [];
      }),
    ),
  ];
}

type CaseRow = {
  project_id: string;
  run_id: string;
  definition: unknown;
  verdict: unknown | null;
  outcome: CaseRecord['outcome'];
};

const CASE_RECORDS = `SELECT c.document AS definition,
       c.project_id, c.run_id, v.document AS verdict,
       COALESCE(v.document->>'status', CASE WHEN EXISTS (
         SELECT 1 FROM case_attempts ca
         WHERE ca.project_id=c.project_id AND ca.run_id=c.run_id AND ca.case_id=c.id
           AND ca.status IN ('running','completed','interrupted','cancelled')
       ) THEN 'inconclusive' ELSE 'not_run' END) AS outcome
  FROM run_cases c
  LEFT JOIN LATERAL (
    SELECT verdict.document
      FROM (
        SELECT a.id AS attempt_id
          FROM case_attempts a
          JOIN jobs j ON j.project_id=a.project_id AND j.id=a.task_id
         WHERE a.project_id=c.project_id AND a.run_id=c.run_id
           AND a.case_id=c.id AND j.role<>'reproducer'
         ORDER BY a.attempt_number DESC LIMIT 1
      ) latest
      JOIN verdicts verdict ON verdict.project_id=c.project_id
        AND verdict.case_id=c.id AND verdict.attempt_id=latest.attempt_id
        AND verdict.valid
     WHERE NOT EXISTS (
       SELECT 1 FROM verdict_invalidations i
        WHERE i.project_id=verdict.project_id AND i.verdict_id=verdict.id
     )
  ) v ON TRUE`;

const parseCaseRecord = (row: CaseRow): CaseRecord =>
  parseContract('CaseRecord', {
    definition: row.definition,
    verdict: row.verdict ?? null,
    outcome: row.outcome,
  });

export function registerExecutionRoutes(router: Router): void {
  // GET /api/v1/runs/{runId}/cases
  router.get('/api/v1/runs/{runId}/cases', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const runId = ctx.params.runId!;

    const cases = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const runRow = (
        await client.query<{ project_id: string }>(
          'SELECT project_id FROM runs WHERE id = $1',
          [runId],
        )
      ).rows[0];
      if (!runRow) throw new StorageError('NOT_FOUND');
      const projectId = runRow.project_id;

      const rows = await client.query<CaseRow>(
        `${CASE_RECORDS} WHERE c.project_id=$1 AND c.run_id=$2 ORDER BY c.id`,
        [projectId, runId],
      );
      const run = await runDTO(client, projectId, runId);
      return (
        await projectReportCases(client, run, rows.rows.map(parseCaseRecord))
      ).cases;
    });

    const { limit, offset } = parsePagination(ctx.query);
    const page = paginate(cases, limit, offset);

    ctx.res.statusCode = 200;
    return parseContract('CaseRecordPage', page);
  });

  // GET /api/v1/cases/{caseId}
  router.get('/api/v1/cases/{caseId}', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const caseId = ctx.params.caseId!;

    const record = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const row = (
        await client.query<CaseRow>(`${CASE_RECORDS} WHERE c.id=$1`, [caseId])
      ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      const run = await runDTO(client, row.project_id, row.run_id);
      return (await projectReportCases(client, run, [parseCaseRecord(row)]))
        .cases[0]!;
    });

    ctx.res.statusCode = 200;
    return parseContract('CaseRecord', record);
  });

  // GET /api/v1/cases/{caseId}/attempts
  router.get('/api/v1/cases/{caseId}/attempts', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const caseId = ctx.params.caseId!;

    const attempts = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const rows = await client.query<{ dto: unknown }>(
        `SELECT jsonb_build_object(
                  'id', a.id,
                  'caseId', a.case_id,
                  'taskId', a.task_id,
                  'attemptNumber', a.attempt_number,
                  'status', a.status,
                  'verdict', v.document,
                  'startedAt', to_char(a.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'finishedAt', to_char(a.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                ) AS dto
         FROM case_attempts a
         LEFT JOIN verdicts v ON v.project_id = a.project_id AND v.case_id = a.case_id AND v.attempt_id = a.id
         WHERE a.case_id = $1
         ORDER BY a.attempt_number ASC`,
        [caseId],
      );

      return rows.rows.map((r) => parseContract('CaseAttempt', r.dto));
    });

    const { limit, offset } = parsePagination(ctx.query);
    const page = paginate(attempts, limit, offset);

    ctx.res.statusCode = 200;
    return parseContract('CaseAttemptPage', page);
  });

  // GET /api/v1/runs/{runId}/tasks
  router.get('/api/v1/runs/{runId}/tasks', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const runId = ctx.params.runId!;

    const tasks = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const runRow = (
        await client.query<{ project_id: string }>(
          'SELECT project_id FROM runs WHERE id=$1',
          [runId],
        )
      ).rows[0];
      if (!runRow) throw new StorageError('NOT_FOUND');
      const rows = await client.query<{
        document: unknown;
        status: Task['status'];
        elapsed_seconds: number;
      }>(
        `SELECT document, status,
             CASE WHEN started_at IS NULL
                    OR (status IN ('succeeded','failed','cancelled','interrupted')
                        AND finished_at IS NULL) THEN 0
               ELSE GREATEST(1, CEIL(EXTRACT(EPOCH FROM
                 (COALESCE(finished_at,clock_timestamp())-started_at))))::integer
             END AS elapsed_seconds
         FROM jobs
         WHERE project_id = $1 AND run_id = $2
         ORDER BY available_at, id`,
        [runRow.project_id, runId],
      );

      return rows.rows.map((r) =>
        parseContract('Task', {
          ...(r.document as Record<string, unknown>),
          status: r.status,
          elapsedSeconds: r.elapsed_seconds,
        }),
      );
    });

    const { limit, offset } = parsePagination(ctx.query);
    const page = paginate(tasks, limit, offset);

    ctx.res.statusCode = 200;
    return parseContract('TaskPage', page);
  });

  // GET /api/v1/tasks/{taskId}/steps
  router.get('/api/v1/tasks/{taskId}/steps', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const taskId = ctx.params.taskId!;
    const { limit, offset } = parsePagination(ctx.query);
    const page = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const job = (
        await client.query<{ project_id: string; run_id: string }>(
          'SELECT project_id,run_id FROM jobs WHERE id=$1',
          [taskId],
        )
      ).rows[0];
      if (!job) throw new StorageError('NOT_FOUND');
      const rows = await client.query<{ document: unknown }>(
        `SELECT document
         FROM steps
         WHERE project_id = $1 AND run_id = $2 AND task_id = $3
         ORDER BY seq, id
         LIMIT $4 OFFSET $5`,
        [job.project_id, job.run_id, taskId, limit + 1, offset],
      );
      return {
        items: rows.rows
          .slice(0, limit)
          .map((r) => parseContract('Step', r.document)),
        nextCursor:
          rows.rows.length > limit
            ? Buffer.from(String(offset + limit)).toString('base64url')
            : null,
      };
    });

    ctx.res.statusCode = 200;
    return parseContract('StepPage', page);
  });

  // GET /api/v1/tasks/{taskId}/recording
  router.get(
    '/api/v1/tasks/{taskId}/recording',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const taskId = ctx.params.taskId!;
      const recording = await ctx.api.db.actor(ctx.actor!, async (client) => {
        const job = (
          await client.query<{
            status: string;
            result: unknown;
            project_id: string;
            run_id: string;
          }>('SELECT status,result,project_id,run_id FROM jobs WHERE id=$1', [
            taskId,
          ])
        ).rows[0];
        if (!job) throw new StorageError('NOT_FOUND');
        const artifacts = (
          await client.query<{ id: string; document: unknown }>(
            `SELECT id,document FROM artifacts
           WHERE project_id=$1 AND run_id=$2 AND task_id=$3
             AND document->>'kind' IN ('rrweb','rrweb_assets','console','network')
             AND document->>'status' IN ('available','degraded')
             AND document->>'redaction' IN ('applied','not_needed')
           ORDER BY document->>'createdAt' DESC,id DESC`,
            [job.project_id, job.run_id, taskId],
          )
        ).rows;
        const byKind = new Map<
          string,
          { id: string; status: Artifact['status'] }
        >();
        for (const row of artifacts) {
          const artifact = parseContract('Artifact', row.document);
          if (!byKind.has(artifact.kind))
            byKind.set(artifact.kind, {
              id: artifact.id,
              status: artifact.status,
            });
        }
        let stored: TaskRecording | null = null;
        try {
          const value =
            job.result && typeof job.result === 'object'
              ? (job.result as Record<string, unknown>)['taskRecording']
              : null;
          if (value) stored = parseContract('TaskRecording', value);
        } catch {
          stored = null;
        }
        if (stored && stored.taskId !== taskId) stored = null;
        const rrweb = byKind.get('rrweb') ?? null;
        const consoleArtifact = byKind.get('console') ?? null;
        const network = byKind.get('network') ?? null;
        const assets = byKind.get('rrweb_assets') ?? null;
        const running = ['queued', 'running', 'waiting'].includes(job.status);
        const status = rrweb
          ? stored?.status === 'degraded' || rrweb.status === 'degraded'
            ? 'degraded'
            : 'available'
          : running
            ? 'recording'
            : 'missing';
        return parseContract('TaskRecording', {
          taskId,
          status,
          rrwebArtifactId: rrweb?.id ?? null,
          consoleArtifactId: consoleArtifact?.id ?? null,
          networkArtifactId: network?.id ?? null,
          assetsArtifactId: rrweb ? (assets?.id ?? null) : null,
          startedAt: stored?.startedAt ?? null,
          endedAt: stored?.endedAt ?? null,
          viewport: stored?.viewport ?? null,
          error:
            stored?.error ??
            (status === 'missing' ? 'No recording for this task.' : null),
        });
      });
      ctx.res.statusCode = 200;
      return recording;
    },
  );

  // GET /api/v1/projects/{projectId}/replay-assets/{sha256}
  // An image/font/stylesheet a recorded page loaded, saved by content. The
  // replay iframe loads it from here (same origin, so the app CSP allows it
  // and fonts need no CORS). The bytes came from the target site, so they are
  // never rendered as a document of this origin: sandboxed, nosniff.
  router.get(
    '/api/v1/projects/{projectId}/replay-assets/{sha256}',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const projectId = ctx.params.projectId!;
      const sha256 = ctx.params.sha256!;
      if (!/^[a-f0-9]{64}$/.test(sha256) || !/^[a-f0-9-]{36}$/i.test(projectId))
        throw new ApiError('NOT_FOUND', 'Replay asset not found', 404);
      // Row-level security hides another project's rows: not found either way.
      const asset = await ctx.api.db.actor(
        ctx.actor!,
        async (client) =>
          (
            await client.query<{ media_type: string; bytes: number }>(
              'SELECT media_type,bytes FROM replay_assets WHERE project_id=$1 AND sha256=$2',
              [projectId, sha256],
            )
          ).rows[0] ?? null,
      );
      if (!asset || !REPLAY_ASSET_MEDIA_TYPES.has(asset.media_type))
        throw new ApiError('NOT_FOUND', 'Replay asset not found', 404);
      let bytes: Buffer;
      try {
        bytes = await ctx.api.artifacts.readReplayAsset({
          projectId,
          sha256,
          byteLength: asset.bytes,
        });
      } catch {
        throw new ApiError(
          'NOT_FOUND',
          'Replay asset content unavailable',
          404,
        );
      }
      ctx.res.writeHead(200, {
        'Content-Type':
          asset.media_type === 'text/css'
            ? 'text/css; charset=utf-8'
            : asset.media_type,
        'Content-Length': bytes.length,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Disposition': `inline; filename="${sha256}"`,
      });
      ctx.res.end(bytes);
      return undefined;
    },
  );

  // GET /api/v1/steps/{stepId}
  router.get('/api/v1/steps/{stepId}', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const stepId = ctx.params.stepId!;

    const step = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const row = (
        await client.query<{ document: unknown }>(
          'SELECT document FROM steps WHERE id = $1',
          [stepId],
        )
      ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      return parseContract('Step', row.document);
    });

    ctx.res.statusCode = 200;
    return step;
  });

  // GET /api/v1/runs/{runId}/event-history
  router.get(
    '/api/v1/runs/{runId}/event-history',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const runId = ctx.params.runId!;

      const afterRaw = ctx.query['afterSeq'];
      const limitRaw = ctx.query['limit'];
      if (
        (afterRaw !== undefined && !/^(0|[1-9]\d*)$/.test(afterRaw)) ||
        (limitRaw !== undefined && !/^[1-9]\d*$/.test(limitRaw))
      ) {
        throw new ApiError(
          'VALIDATION_ERROR',
          'Invalid event-history pagination',
          422,
        );
      }
      const afterSeq = afterRaw === undefined ? 0 : Number(afterRaw);
      const limit = limitRaw === undefined ? 20 : Number(limitRaw);
      const validateQuery = getApiValidator('listEventHistory', {
        kind: 'parameters',
        location: 'query',
      });
      if (
        !Number.isSafeInteger(afterSeq) ||
        !validateQuery({ afterSeq, limit })
      ) {
        throw new ApiError(
          'VALIDATION_ERROR',
          'Invalid event-history pagination',
          422,
        );
      }

      const { items, nextCursor } = await ctx.api.db.actor(
        ctx.actor!,
        async (client) => {
          const run = (
            await client.query<{ project_id: string }>(
              'SELECT project_id FROM runs WHERE id=$1',
              [runId],
            )
          ).rows[0];
          if (!run) throw new StorageError('NOT_FOUND');
          const rows = await client.query<{
            seq: string;
            type: RunEvent['type'];
            payload: unknown;
            created_at: Date;
          }>(
            `SELECT seq, type, payload, created_at
         FROM run_events
         WHERE project_id = $1 AND run_id = $2 AND seq > $3
         ORDER BY seq ASC
         LIMIT $4`,
            [run.project_id, runId, afterSeq, limit + 1],
          );

          const hasMore = rows.rows.length > limit;
          const slice = hasMore ? rows.rows.slice(0, limit) : rows.rows;
          const eventItems = slice.map((r) =>
            parseContract('RunEvent', {
              schemaVersion: 1,
              id: String(r.seq),
              runId,
              seq: Number(r.seq),
              type: r.type,
              at: r.created_at.toISOString(),
              payload: r.payload,
            }),
          );

          const next =
            hasMore && slice.length > 0
              ? String(slice[slice.length - 1]!.seq)
              : null;
          return { items: eventItems, nextCursor: next };
        },
      );

      ctx.res.statusCode = 200;
      return parseContract('RunEventPage', { items, nextCursor });
    },
  );

  // GET /api/v1/runs/{runId}/findings
  router.get('/api/v1/runs/{runId}/findings', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const runId = ctx.params.runId!;

    const findings = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const run = (
        await client.query<{ project_id: string }>(
          'SELECT project_id FROM runs WHERE id=$1',
          [runId],
        )
      ).rows[0];
      if (!run) throw new StorageError('NOT_FOUND');
      const rows = await client.query<{ document: unknown }>(
        `SELECT document
         FROM findings
         WHERE project_id = $1 AND run_id = $2
         ORDER BY id`,
        [run.project_id, runId],
      );
      return rows.rows.map((r) => parseContract('Finding', r.document));
    });

    const { limit, offset } = parsePagination(ctx.query);
    const page = paginate(findings, limit, offset);

    ctx.res.statusCode = 200;
    return parseContract('FindingPage', page);
  });

  // GET /api/v1/projects/{projectId}/findings
  // Unique problems across the project's runs, in review buckets.
  router.get(
    '/api/v1/projects/{projectId}/findings',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const projectId = ctx.params.projectId!;
      const state = ctx.query['state'] ?? 'all';
      if (
        state !== 'all' &&
        !(PROJECT_FINDING_STATES as readonly string[]).includes(state)
      )
        throw new ApiError('VALIDATION_ERROR', 'Invalid state', 422);
      const { limit, offset } = parsePagination(ctx.query);
      const sources = await ctx.api.db.actor(ctx.actor!, async (client) => {
        if (
          !(
            await client.query('SELECT 1 FROM projects WHERE id=$1', [
              projectId,
            ])
          ).rowCount
        )
          throw new StorageError('NOT_FOUND');
        const rows = await client.query<{
          document: unknown;
          run_id: string;
          created_at: Date;
          title: string | null;
        }>(
          `SELECT f.document, f.run_id, r.created_at, s.document->>'title' AS title
           FROM findings f
           JOIN runs r ON r.project_id=f.project_id AND r.id=f.run_id
           LEFT JOIN run_sessions s ON s.project_id=f.project_id AND s.run_id=f.run_id
           WHERE f.project_id=$1
           ORDER BY r.created_at DESC, f.id
           LIMIT 5000`,
          [projectId],
        );
        return rows.rows.map((row) => ({
          finding: parseContract('Finding', row.document),
          runId: row.run_id,
          runCreatedAt: row.created_at.toISOString(),
          runTitle: row.title ? row.title.slice(0, 200) : null,
        }));
      });
      const rows = projectFindingRows(sources);
      const page = paginate(
        state === 'all'
          ? rows
          : rows.filter((row) => row.reviewState === state),
        limit,
        offset,
      );
      ctx.res.statusCode = 200;
      return parseContract('ProjectFindingPage', {
        ...page,
        counts: projectFindingCounts(rows),
      });
    },
  );

  // GET /api/v1/findings/{findingId}
  router.get('/api/v1/findings/{findingId}', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const findingId = ctx.params.findingId!;

    const finding = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const row = (
        await client.query<{ document: unknown }>(
          'SELECT document FROM findings WHERE id = $1',
          [findingId],
        )
      ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      return parseContract('Finding', row.document);
    });

    ctx.res.statusCode = 200;
    return finding;
  });

  // POST /api/v1/findings/{findingId}/triage-preview
  router.post(
    '/api/v1/findings/{findingId}/triage-preview',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const findingId = ctx.params.findingId!;
      const input = parseContract('TriageInput', ctx.body);

      const preview = await ctx.api.db.actor(ctx.actor!, async (client) => {
        const findingRow = (
          await client.query<{ project_id: string; version: number }>(
            'SELECT project_id, version FROM findings WHERE id = $1',
            [findingId],
          )
        ).rows[0];
        if (!findingRow) throw new StorageError('NOT_FOUND');

        if (findingRow.version !== input.expectedVersion) {
          throw new StorageError('VERSION_CONFLICT');
        }

        const previewId = randomUUID();
        const token = newToken();
        const tokenH = hashToken(token);
        const approvedBody = {
          expectedVersion: input.expectedVersion,
          disposition: input.disposition,
          reason: input.reason,
        };
        const bodyHash = hashPayload(approvedBody);
        const expiresAt = new Date(Date.now() + 300000).toISOString();

        await client.query(
          `INSERT INTO confirmation_previews(id, project_id, finding_id, actor_id, expected_version, body_hash, token_hash, expires_at, approved_body)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            previewId,
            findingRow.project_id,
            findingId,
            ctx.actor!.userId,
            input.expectedVersion,
            bodyHash,
            tokenH,
            expiresAt,
            approvedBody,
          ],
        );

        return parseContract('TriagePreview', {
          findingId,
          expectedVersion: input.expectedVersion,
          disposition: input.disposition,
          reason: input.reason,
          confirmationToken: token,
          expiresAt,
        });
      });

      ctx.res.statusCode = 200;
      return preview;
    },
  );

  // POST /api/v1/findings/{findingId}/triage
  router.post(
    '/api/v1/findings/{findingId}/triage',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const findingId = ctx.params.findingId!;
      const input = parseContract('TriageCommit', ctx.body);

      const updatedFinding = await ctx.api.db.actor(
        ctx.actor!,
        async (client) => {
          const tokenH = hashToken(input.confirmationToken);

          const previewRow = (
            await client.query<{
              id: string;
              project_id: string;
              finding_id: string;
              actor_id: string;
              expected_version: number;
              body_hash: string;
              expires_at: Date;
              consumed_at: Date | null;
            }>(
              'SELECT * FROM confirmation_previews WHERE token_hash = $1 FOR UPDATE',
              [tokenH],
            )
          ).rows[0];

          if (!previewRow) {
            throw new StorageError('VALIDATION_ERROR');
          }

          if (previewRow.consumed_at !== null) {
            throw new StorageError('VERSION_CONFLICT');
          }

          if (previewRow.expires_at.getTime() <= Date.now()) {
            throw new StorageError('VERSION_CONFLICT');
          }

          if (
            previewRow.finding_id !== findingId ||
            previewRow.actor_id !== ctx.actor!.userId
          ) {
            throw new StorageError('FORBIDDEN');
          }

          if (previewRow.expected_version !== input.expectedVersion) {
            throw new StorageError('VERSION_CONFLICT');
          }

          const expectedBodyHash = hashPayload({
            expectedVersion: input.expectedVersion,
            disposition: input.disposition,
            reason: input.reason,
          });

          if (previewRow.body_hash !== expectedBodyHash) {
            throw new StorageError('VALIDATION_ERROR');
          }

          // Mark preview as consumed (single-use)
          await client.query(
            'UPDATE confirmation_previews SET consumed_at = clock_timestamp() WHERE id = $1',
            [previewRow.id],
          );

          // Fetch current finding
          const findingRow = (
            await client.query<{
              project_id: string;
              run_id: string;
              version: number;
              document: unknown;
            }>(
              'SELECT project_id, run_id, version, document FROM findings WHERE id = $1 FOR UPDATE',
              [findingId],
            )
          ).rows[0];

          if (!findingRow) throw new StorageError('NOT_FOUND');
          if (findingRow.version !== input.expectedVersion) {
            throw new StorageError('VERSION_CONFLICT');
          }

          const currentDoc = findingRow.document as Record<string, unknown>;
          const nextVersion = findingRow.version + 1;
          const triageDoc = {
            expectedVersion: input.expectedVersion,
            disposition: input.disposition,
            reason: input.reason,
          };

          const updatedDoc: Finding = parseContract('Finding', {
            ...currentDoc,
            version: nextVersion,
            triageDisposition: input.disposition,
          });

          await client.query(
            'UPDATE findings SET version = version + 1, document = $2 WHERE id = $1',
            [findingId, updatedDoc],
          );

          // Record in triage table
          await client.query(
            'INSERT INTO triage(id, project_id, finding_id, actor_id, preview_id, document) VALUES($1, $2, $3, $4, $5, $6)',
            [
              randomUUID(),
              previewRow.project_id,
              findingId,
              ctx.actor!.userId,
              previewRow.id,
              triageDoc,
            ],
          );

          await appendEvent(
            client,
            previewRow.project_id,
            findingRow.run_id,
            'finding.updated',
            updatedDoc,
          );
          await audit(
            client,
            'finding.triaged',
            findingId,
            previewRow.project_id,
            nextVersion,
          );

          const knowledgeDraft = buildTriageKnowledgeDraft({
            finding: updatedDoc,
            disposition: input.disposition,
            reason: input.reason,
            runId: findingRow.run_id,
          });
          if (knowledgeDraft) {
            await client.query('SAVEPOINT triage_knowledge_draft');
            try {
              await authorize(client, previewRow.project_id, 'knowledge.write');
              const existingRows = await client.query<{ document: unknown }>(
                `SELECT v.document
                 FROM knowledge k
                 JOIN knowledge_versions v
                   ON v.project_id = k.project_id
                  AND v.knowledge_id = k.id
                  AND v.version = k.version
                 WHERE k.project_id = $1`,
                [previewRow.project_id],
              );
              const existingKnowledge = existingRows.rows.map((r) =>
                parseContract('Knowledge', r.document),
              );
              if (!hasKnowledgeForFinding(existingKnowledge, findingId)) {
                const knowledgeDoc = parseContract('Knowledge', {
                  id: randomUUID(),
                  projectId: previewRow.project_id,
                  title: knowledgeDraft.title,
                  kind: knowledgeDraft.kind,
                  text: knowledgeDraft.text,
                  approved: knowledgeDraft.approved,
                  version: 1,
                  origin: knowledgeDraft.origin,
                });
                await client.query(
                  'INSERT INTO knowledge(id, project_id) VALUES($1, $2)',
                  [knowledgeDoc.id, previewRow.project_id],
                );
                await client.query(
                  'INSERT INTO knowledge_versions(id, project_id, knowledge_id, version, document, author_id) VALUES($1, $2, $3, 1, $4, $5)',
                  [
                    randomUUID(),
                    previewRow.project_id,
                    knowledgeDoc.id,
                    knowledgeDoc,
                    ctx.actor!.userId,
                  ],
                );
                await audit(
                  client,
                  'knowledge.created',
                  knowledgeDoc.id,
                  previewRow.project_id,
                );
              }
              await client.query('RELEASE SAVEPOINT triage_knowledge_draft');
            } catch (error) {
              await client.query(
                'ROLLBACK TO SAVEPOINT triage_knowledge_draft',
              );
              await client.query('RELEASE SAVEPOINT triage_knowledge_draft');
              const sqlCode = (error as { code?: string })?.code;
              if (
                !(
                  error instanceof StorageError && error.code === 'FORBIDDEN'
                ) &&
                sqlCode !== '42501'
              ) {
                throw error;
              }
            }
          }

          return updatedDoc;
        },
      );

      ctx.res.statusCode = 200;
      return parseContract('Finding', updatedFinding);
    },
  );

  // GET /api/v1/runs/{runId}/report
  router.get('/api/v1/runs/{runId}/report', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const runId = ctx.params.runId!;

    const report = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const runRow = (
        await client.query<{ project_id: string }>(
          'SELECT project_id FROM runs WHERE id = $1',
          [runId],
        )
      ).rows[0];
      if (!runRow) throw new StorageError('NOT_FOUND');
      const projectId = runRow.project_id;

      const run = await runDTO(client, projectId, runId);

      // Cases
      const caseRows = await client.query<CaseRow>(
        `${CASE_RECORDS} WHERE c.project_id=$1 AND c.run_id=$2 ORDER BY c.id`,
        [projectId, runId],
      );
      const projected = await projectReportCases(
        client,
        run,
        caseRows.rows.map(parseCaseRecord),
      );
      const { summary } = projected;

      // Findings
      const findingRows = await client.query<{ document: unknown }>(
        'SELECT document FROM findings WHERE project_id = $1 AND run_id = $2 ORDER BY id',
        [projectId, runId],
      );
      const findings: Finding[] = findingRows.rows.map((r) =>
        parseContract('Finding', r.document),
      );

      // Reproductions
      const reproRows = await client.query<{ document: unknown }>(
        'SELECT document FROM reproductions WHERE project_id = $1 AND run_id = $2 ORDER BY id',
        [projectId, runId],
      );
      const reproductions: Reproduction[] = reproRows.rows.map((r) =>
        parseContract('Reproduction', r.document),
      );

      // Artifacts
      const artifactRows = await client.query<{ document: unknown }>(
        'SELECT document FROM artifacts WHERE project_id = $1 AND run_id = $2 ORDER BY id',
        [projectId, runId],
      );
      const artifacts: Artifact[] = artifactRows.rows.map((r) =>
        parseContract('Artifact', r.document),
      );

      // Model requests contain actual provider diagnostics; reservation counters
      // are BudgetUsed, not ModelUsage DTOs.
      const usageRows = await client.query<{
        diagnostic: Record<string, unknown>;
        configured_model_id: string;
      }>(
        `SELECT m.redacted_diagnostic AS diagnostic,
                COALESCE(m.redacted_diagnostic->>'configuredModelId',v.document->>'configuredModelId','unknown') AS configured_model_id
         FROM model_requests m
         LEFT JOIN model_profile_versions v ON v.profile_id::text=m.redacted_diagnostic->>'profileId'
           AND v.version::text=m.redacted_diagnostic->>'profileVersion'
         WHERE m.project_id=$1 AND m.run_id=$2 ORDER BY m.request_id`,
        [projectId, runId],
      );
      const grouped = new Map<
        string,
        { usage: ModelUsage; sources: Set<string> }
      >();
      for (const row of usageRows.rows) {
        const d = row.diagnostic;
        if (typeof d['profileId'] !== 'string') continue;
        const reportedModelId =
          typeof d['reportedModelId'] === 'string'
            ? d['reportedModelId']
            : null;
        const key = JSON.stringify([
          d['profileId'],
          row.configured_model_id,
          reportedModelId,
        ]);
        let group = grouped.get(key);
        if (!group) {
          group = {
            usage: {
              profileId: d['profileId'],
              configuredModelId: row.configured_model_id,
              reportedModelId,
              requests: 0,
              inputTokens: 0,
              outputTokens: 0,
              usageSource: 'unknown',
            },
            sources: new Set(),
          };
          grouped.set(key, group);
        }
        group.usage.requests++;
        group.sources.add(
          typeof d['usageSource'] === 'string' ? d['usageSource'] : 'unknown',
        );
        for (const field of ['inputTokens', 'outputTokens'] as const) {
          const value = d[field];
          group.usage[field] =
            group.usage[field] !== null &&
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0
              ? group.usage[field] + value
              : null;
        }
      }
      const modelUsage = [...grouped.values()].map(({ usage, sources }) =>
        parseContract('ModelUsage', {
          ...usage,
          usageSource:
            sources.size > 1
              ? 'mixed'
              : ['reported', 'estimated'].includes([...sources][0] ?? '')
                ? [...sources][0]
                : 'unknown',
        }),
      );

      const { session, sourceWarnings } = await readReportSession(
        client,
        run,
        projected,
        findings,
      );
      const cleanupRows = (
        await client.query<{ status: string | null }>(
          "SELECT result->>'cleanupStatus' AS status FROM jobs WHERE project_id=$1 AND run_id=$2 AND role='finalizer'",
          [projectId, runId],
        )
      ).rows;
      const resolvedCleanup = resolveCleanupStatus(
        run.status,
        cleanupRows.map((row) => row.status),
      ).status;
      const businessCleanupUnverified =
        run.effectiveConfig.actionPolicy === 'approved_workflows' &&
        ['not_required', 'succeeded', 'manual_required'].includes(
          resolvedCleanup,
        );
      return parseContract('Report', {
        schemaVersion: 1,
        example: false,
        generatedAt: new Date().toISOString(),
        run: projected.run,
        summary,
        cases: projected.cases,
        findings,
        reproductions,
        artifacts,
        modelUsage,
        ...(session ? { session } : {}),
        // While the session runs, the planner's latest gaps are part of it.
        coverageGaps: distinctGaps([
          ...(session?.coverageGaps ?? []),
          ...(session?.plannerGaps ?? []),
          ...sourceWarnings,
        ]),
        cleanupStatus: businessCleanupUnverified
          ? 'manual_required'
          : resolvedCleanup,
        warnings: [
          ...projected.warnings,
          ...sourceWarnings,
          ...(businessCleanupUnverified
            ? [
                '本次允许业务操作，尚无独立的测试数据清理证据，请核对并清理测试数据。',
              ]
            : []),
          ...(run.terminationReason === 'model_failure'
            ? modelFailureWarnings(usageRows.rows.map((row) => row.diagnostic))
            : []),
        ].slice(0, REPORT_WARNING_LIMIT),
      });
    });

    ctx.res.statusCode = 200;
    return report;
  });

  // POST /api/v1/runs/{runId}/exports
  router.post('/api/v1/runs/{runId}/exports', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const runId = ctx.params.runId!;
    const input = parseContract('ExportInput', ctx.body);

    const store = createAsyncExportArtifactStore(ctx.api.artifacts.root);
    const service = new ExportService({ artifactStore: store });

    // Phase 1: Short read transaction — authorize and load the run/report model
    // from PostgreSQL without any disk I/O, then commit and release the connection.
    const { projectId, built, diagnostics } = await ctx.api.db.actor(
      ctx.actor!,
      async (client) => {
        const runRow = (
          await client.query<{ project_id: string }>(
            'SELECT project_id FROM runs WHERE id = $1',
            [runId],
          )
        ).rows[0];
        if (!runRow) throw new StorageError('NOT_FOUND');
        const projectId = runRow.project_id;
        await authorize(client, projectId, 'run');
        const built = await new ReportBuilder().build(client, projectId, runId);
        const diagnostics =
          built.run.terminationReason === 'model_failure'
            ? (
                await client.query<{ diagnostic: Record<string, unknown> }>(
                  'SELECT redacted_diagnostic AS diagnostic FROM model_requests WHERE project_id=$1 AND run_id=$2 ORDER BY request_id',
                  [projectId, runId],
                )
              ).rows.map((row) => row.diagnostic)
            : [];
        return { projectId, built, diagnostics };
      },
    );

    // Phase 2: Outside any DB transaction — verify evidence files on disk,
    // pack offline ZIP asynchronously (libuv deflateRaw), and persist blob.
    const refs = await validateEvidenceReferences(
      projectId,
      runId,
      built.artifacts,
      built.cases.flatMap((c) => (c.verdict ? [c.verdict] : [])),
      built.findings,
      built.reproductions,
      store,
    );
    const replayWarnings = assessReplayDegradation(
      built.artifacts,
      [],
      refs.manifest,
    ).warnings;
    // The builder already includes the projected session; add diagnostics
    // and combine its coverage gaps with the planner's notes.
    const { session } = built;
    const report = parseContract('Report', {
      ...built,
      coverageGaps: distinctGaps([
        ...(session?.coverageGaps ?? []),
        ...(session?.plannerGaps ?? []),
        ...built.coverageGaps,
      ]),
      warnings: [
        ...new Set([
          ...built.warnings,
          ...refs.warnings,
          ...replayWarnings,
          ...modelFailureWarnings(diagnostics),
        ]),
      ].slice(0, REPORT_WARNING_LIMIT),
    });

    let preparedZip: PreparedZipExport | null = null;
    let nonZipPayload: { artifact: Artifact; doc: Export } | null = null;
    let writtenArtifactId: string;

    if (input.format === 'zip') {
      preparedZip = await service.prepareZipExport(report, refs.manifest);
      writtenArtifactId = preparedZip.zipArtifact.id;
    } else {
      const content =
        input.format === 'json'
          ? service.exportJson(report).content
          : service.exportMarkdown(report, refs.manifest).content;
      const bytes = Buffer.from(content, 'utf8');
      const artifactId = randomUUID();
      const artifact = await store.put(
        {
          id: artifactId,
          projectId,
          runId,
          kind: 'export',
          redaction: 'not_needed',
          bytes: bytes.length,
          sha256: store.checksum(bytes),
        },
        bytes,
      );
      const doc: Export = parseContract('Export', {
        id: randomUUID(),
        runId,
        status: 'ready',
        format: input.format,
        artifactId,
        snapshotAt: new Date().toISOString(),
        error: null,
      });
      nonZipPayload = { artifact, doc };
      writtenArtifactId = artifactId;
    }

    // Phase 3: Short write transaction — re-verify run visibility & permission
    // before inserting artifacts and exports rows. Best-effort cleanup of the
    // orphan blob if the write transaction fails.
    let exportRecord: Export;
    try {
      exportRecord = await ctx.api.db.actor(ctx.actor!, async (client) => {
        const runRow = (
          await client.query<{ project_id: string }>(
            'SELECT project_id FROM runs WHERE id = $1',
            [runId],
          )
        ).rows[0];
        if (!runRow || runRow.project_id !== projectId)
          throw new StorageError('NOT_FOUND');
        await authorize(client, projectId, 'run');
        if (preparedZip) {
          return service.persistZipExport(client, report, preparedZip);
        }
        const { artifact, doc } = nonZipPayload!;
        await client.query(
          `INSERT INTO artifacts(id, project_id, run_id, document, retain_until, held)
           VALUES($1,$2,$3,$4,clock_timestamp()+interval '30 days',false)`,
          [artifact.id, projectId, runId, artifact],
        );
        await client.query(
          `INSERT INTO exports(id, project_id, run_id, status, document, report_snapshot, artifact_id, retain_until, held)
           VALUES($1,$2,$3,'ready',$4,$5,$6,clock_timestamp()+interval '30 days',false)`,
          [doc.id, projectId, runId, doc, report, artifact.id],
        );
        return doc;
      });
    } catch (error) {
      await store.delete(projectId, runId, writtenArtifactId).catch(() => {});
      throw error;
    }

    ctx.res.statusCode = 202;
    return exportRecord;
  });

  // GET /api/v1/exports/{exportId}
  router.get('/api/v1/exports/{exportId}', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const exportId = ctx.params.exportId!;

    const exportRecord = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const row = (
        await client.query<{ document: unknown }>(
          'SELECT document FROM exports WHERE id = $1',
          [exportId],
        )
      ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      return parseContract('Export', row.document);
    });

    ctx.res.statusCode = 200;
    return exportRecord;
  });

  // GET /api/v1/artifacts/{artifactId}
  router.get('/api/v1/artifacts/{artifactId}', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const artifactId = ctx.params.artifactId!;

    const artifact = await ctx.api.db.actor(ctx.actor!, async (client) => {
      const row = (
        await client.query<{ document: unknown }>(
          'SELECT document FROM artifacts WHERE id = $1',
          [artifactId],
        )
      ).rows[0];
      if (!row) throw new StorageError('NOT_FOUND');
      return parseContract('Artifact', row.document);
    });

    ctx.res.statusCode = 200;
    return artifact;
  });

  // GET /api/v1/artifacts/{artifactId}/content
  router.get(
    '/api/v1/artifacts/{artifactId}/content',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const artifactId = ctx.params.artifactId!;

      const artifact = await ctx.api.db.actor(ctx.actor!, async (client) => {
        const row = (
          await client.query<{ document: unknown }>(
            'SELECT document FROM artifacts WHERE id = $1',
            [artifactId],
          )
        ).rows[0];
        if (!row) throw new StorageError('NOT_FOUND');
        return parseContract('Artifact', row.document);
      });
      if (artifact.status === 'missing' || artifact.status === 'failed') {
        throw new ApiError('NOT_FOUND', 'Artifact content unavailable', 404);
      }
      let bytes: Buffer;
      try {
        bytes = await ctx.api.artifacts.get(
          artifact.projectId,
          artifact.runId,
          artifact.id,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code !== 'ENOENT'
        )
          throw error;
        throw new ApiError('NOT_FOUND', 'Artifact content unavailable', 404);
      }
      if (
        createHash('sha256').update(bytes).digest('hex') !== artifact.sha256
      ) {
        throw new ApiError(
          'SERVICE_UNAVAILABLE',
          'Artifact checksum mismatch',
          503,
        );
      }

      const exportFormat =
        artifact.kind === 'export'
          ? await ctx.api.db.actor(
              ctx.actor!,
              async (client) =>
                (
                  await client.query<{ format: string }>(
                    "SELECT document->>'format' AS format FROM exports WHERE artifact_id=$1",
                    [artifactId],
                  )
                ).rows[0]?.format,
            )
          : null;
      const contentType =
        artifact.kind === 'screenshot'
          ? 'image/png'
          : artifact.kind === 'rrweb'
            ? 'application/gzip'
            : artifact.kind === 'network' ||
                artifact.kind === 'console' ||
                artifact.kind === 'rrweb_assets'
              ? 'application/json'
              : artifact.kind === 'export'
                ? exportFormat === 'json'
                  ? 'application/json'
                  : exportFormat === 'markdown'
                    ? 'text/markdown; charset=utf-8'
                    : 'application/zip'
                : 'application/octet-stream';

      const range = ctx.headers['range'];
      let start = 0;
      let end = bytes.length - 1;
      if (range !== undefined) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match && (match[1] || match[2])) {
          if (match[1]) {
            start = Number(match[1]);
            end = match[2] ? Number(match[2]) : end;
          } else {
            const suffix = Number(match[2]);
            start =
              suffix > 0 ? Math.max(0, bytes.length - suffix) : bytes.length;
          }
        } else start = bytes.length;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start >= bytes.length ||
          end < start
        ) {
          ctx.res.writeHead(416, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Range': `bytes */${bytes.length}`,
          });
          ctx.res.end(
            JSON.stringify(
              parseContract('Error', {
                code: 'VALIDATION_ERROR',
                message: 'Unsatisfiable byte range',
                requestId: ctx.requestId,
              }),
            ),
          );
          return undefined;
        }
        end = Math.min(end, bytes.length - 1);
      }
      const chunk = bytes.subarray(start, end + 1);
      ctx.res.writeHead(range === undefined ? 200 : 206, {
        'Content-Type': contentType,
        'Content-Length': chunk.length,
        'Accept-Ranges': 'bytes',
        ...(range === undefined
          ? {}
          : { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` }),
        'Content-Disposition': `inline; filename="${artifactId}.${artifact.kind === 'screenshot' ? 'png' : artifact.kind === 'rrweb' ? 'json.gz' : exportFormat === 'json' ? 'json' : exportFormat === 'markdown' ? 'md' : exportFormat === 'zip' ? 'zip' : 'bin'}"`,
      });
      ctx.res.end(chunk);
      return undefined;
    },
  );
}
