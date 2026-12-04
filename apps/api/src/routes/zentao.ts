import { randomUUID, createHash } from 'node:crypto';
import { parseContract } from '@localqa/contracts';
import type {
  Artifact,
  CaseDefinition,
  Finding,
  ZentaoBugDraft,
  ZentaoSettings,
} from '@localqa/contracts';
import {
  StorageError,
  appendEvent,
  audit,
  authorize,
  runDTO,
  type Actor,
} from '@localqa/storage';
import { requireAuth } from '../auth.js';
import { ApiError } from '../errors.js';
import type { Router } from '../router.js';
import type { ApiContext, RequestContext } from '../types.js';
import { tx } from '../tx.js';
import {
  ZentaoClient,
  ZentaoError,
  buildBugDraft,
  bugUrl,
  imageType,
  normalizeBaseUrl,
  stripLocalPaths,
  type ZentaoCredentials,
} from '../zentao.js';

type Client = Parameters<Parameters<ApiContext['db']['actor']>[1]>[0];
type IntegrationRow = {
  document: Record<string, unknown>;
  version: number;
  credential_id: string | null;
  password_ciphertext: Buffer | null;
  password_nonce: Buffer | null;
  password_tag: Buffer | null;
  password_key_version: number | null;
};
const PURPOSE = 'zentao_password';
/** Screenshots attached to one bug at most. */
const ATTACHMENT_LIMIT = 5;
/** Findings checked per sync call, least recently synced first. */
const SYNC_LIMIT = 200;
const submitting = new Set<string>();

async function readRow(
  client: Client,
  projectId: string,
  lock = false,
): Promise<IntegrationRow | null> {
  return (
    (
      await client.query<IntegrationRow>(
        `SELECT document,version,credential_id,password_ciphertext,password_nonce,password_tag,password_key_version
         FROM project_integrations WHERE project_id=$1 AND kind='zentao'${lock ? ' FOR UPDATE' : ''}`,
        [projectId],
      )
    ).rows[0] ?? null
  );
}

function toSettings(
  projectId: string,
  row: IntegrationRow | null,
): ZentaoSettings {
  return parseContract('ZentaoSettings', {
    enabled: false,
    baseUrl: null,
    account: null,
    productId: null,
    moduleId: null,
    openedBuild: 'trunk',
    developerAccount: null,
    productOwnerAccount: null,
    ...(row?.document ?? {}),
    projectId,
    hasPassword: Boolean(row?.credential_id),
    version: row?.version ?? 0,
  });
}

async function projectOf(client: Client, projectId: string): Promise<void> {
  const row = (
    await client.query('SELECT 1 FROM projects WHERE id=$1', [projectId])
  ).rows[0];
  if (!row) throw new StorageError('NOT_FOUND');
}

/** Settings plus the decrypted credential; throws when ZenTao is not set up. */
async function loadCredentials(
  api: ApiContext,
  client: Client,
  projectId: string,
): Promise<{ settings: ZentaoSettings; credentials: ZentaoCredentials }> {
  const row = await readRow(client, projectId);
  const settings = toSettings(projectId, row);
  if (
    !row ||
    !settings.enabled ||
    !settings.baseUrl ||
    !settings.account ||
    !settings.productId ||
    !row.credential_id ||
    !row.password_ciphertext ||
    !row.password_nonce ||
    !row.password_tag ||
    !row.password_key_version
  )
    throw new ApiError(
      'VALIDATION_ERROR',
      '这个项目还没有启用禅道，或禅道地址、账号、密码、产品没有配全。',
      409,
    );
  const password = api.vault.decrypt(
    {
      ciphertext: row.password_ciphertext,
      nonce: row.password_nonce,
      authTag: row.password_tag,
      keyVersion: row.password_key_version,
    },
    { projectId, secretId: row.credential_id, purpose: PURPOSE },
  );
  return {
    settings,
    credentials: {
      baseUrl: settings.baseUrl,
      account: settings.account,
      password,
    },
  };
}

function zentaoFailure(error: unknown): never {
  if (error instanceof ZentaoError)
    throw new ApiError(
      error.kind === 'auth' ? 'FORBIDDEN' : 'SERVICE_UNAVAILABLE',
      error.message,
      error.kind === 'auth' ? 403 : 502,
    );
  throw error;
}

async function readFinding(
  client: Client,
  findingId: string,
  lock = false,
): Promise<{
  projectId: string;
  runId: string;
  version: number;
  finding: Finding;
}> {
  const row = (
    await client.query<{
      project_id: string;
      run_id: string;
      version: number;
      document: unknown;
    }>(
      `SELECT project_id,run_id,version,document FROM findings WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,
      [findingId],
    )
  ).rows[0];
  if (!row) throw new StorageError('NOT_FOUND');
  return {
    projectId: row.project_id,
    runId: row.run_id,
    version: row.version,
    finding: parseContract('Finding', row.document),
  };
}

/** The finding's screenshots ZenTao may receive, in evidence order. */
async function screenshots(
  client: Client,
  projectId: string,
  finding: Finding,
): Promise<Artifact[]> {
  if (!finding.evidenceRefs.length) return [];
  const rows = (
    await client.query<{ document: unknown }>(
      `SELECT document FROM artifacts WHERE project_id=$1 AND id = ANY($2::uuid[])
         AND document->>'kind'='screenshot' AND document->>'status' IN ('available','degraded')`,
      [projectId, finding.evidenceRefs],
    )
  ).rows.map((row) => parseContract('Artifact', row.document));
  const order = new Map(finding.evidenceRefs.map((id, i) => [id, i]));
  // The last screenshots usually show the failure; keep those.
  return rows
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    .slice(-ATTACHMENT_LIMIT);
}

/** Refreshes ZenTao status on linked findings. Used by the route and, best
 * effort, when a run starts so the planner sees bugs resolved since. */
export async function syncZentaoStatuses(
  api: ApiContext,
  actor: Actor,
  projectId: string,
): Promise<{ checked: number; updated: number; failed: number }> {
  const loaded = await tx(api, actor, async (client) => {
    await authorize(client, projectId, 'run');
    const { credentials } = await loadCredentials(api, client, projectId);
    const linked = (
      await client.query<{ id: string; document: Finding }>(
        `SELECT f.id,f.document FROM findings f
           LEFT JOIN zentao_sync_cursor c ON c.project_id=f.project_id AND c.finding_id=f.id
         WHERE f.project_id=$1 AND f.document->'externalIssue'->>'system'='zentao'
         ORDER BY c.synced_at NULLS FIRST,f.id LIMIT $2`,
        [projectId, SYNC_LIMIT],
      )
    ).rows;
    return { credentials, linked };
  });
  const zentao = new ZentaoClient(loaded.credentials, api.modelTransport);
  const changes: Array<{
    id: string;
    status: string | null;
    resolution: string | null;
    before: { status: string | null; resolution: string | null };
  }> = [];
  let failed = 0;
  for (const row of loaded.linked) {
    const issue = row.document.externalIssue;
    if (!issue) continue;
    try {
      const current = await zentao.bug(issue.id);
      if (
        current.status !== issue.status ||
        current.resolution !== issue.resolution
      )
        changes.push({
          id: row.id,
          status: current.status,
          resolution: current.resolution,
          before: { status: issue.status, resolution: issue.resolution },
        });
    } catch (error) {
      if (error instanceof ZentaoError && error.kind === 'auth')
        zentaoFailure(error);
      failed += 1;
    }
  }
  // Every bug checked this time, changed or not (or failing), goes to the
  // back of the queue. The cursor lives in its own table: a finding only
  // changes (with a new version) when its ZenTao status really changed.
  const now = new Date().toISOString();
  const checkedIds = loaded.linked.map((row) => row.id);
  if (checkedIds.length)
    await tx(api, actor, (client) =>
      client.query(
        `INSERT INTO zentao_sync_cursor(project_id,finding_id,synced_at)
         SELECT $1, id, $3::timestamptz FROM unnest($2::uuid[]) AS id
         ON CONFLICT(project_id,finding_id) DO UPDATE SET synced_at=EXCLUDED.synced_at`,
        [projectId, checkedIds, now],
      ),
    );
  if (changes.length)
    await tx(api, actor, async (client) => {
      for (const change of changes) {
        const current = await readFinding(client, change.id, true);
        const issue = current.finding.externalIssue;
        // Another sync wrote first: this result may be older, drop it.
        if (
          !issue ||
          issue.status !== change.before.status ||
          issue.resolution !== change.before.resolution
        )
          continue;
        const updated = parseContract('Finding', {
          ...current.finding,
          version: current.version + 1,
          externalIssue: {
            ...issue,
            status: change.status,
            resolution: change.resolution,
            syncedAt: now,
          },
        });
        await client.query(
          'UPDATE findings SET version=version+1, document=$2 WHERE id=$1',
          [change.id, updated],
        );
        await appendEvent(
          client,
          current.projectId,
          current.runId,
          'finding.updated',
          updated,
        );
      }
    });
  return { checked: loaded.linked.length, updated: changes.length, failed };
}

export function registerZentaoRoutes(router: Router): void {
  const path = '/api/v1/projects/{projectId}/integrations/zentao';

  router.get(path, async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projectId = ctx.params.projectId!;
    const settings = await tx(ctx.api, ctx.actor!, async (client) => {
      await projectOf(client, projectId);
      return toSettings(projectId, await readRow(client, projectId));
    });
    ctx.res.statusCode = 200;
    return settings;
  });

  router.put(path, async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projectId = ctx.params.projectId!;
    const input = parseContract('ZentaoSettingsUpdate', ctx.body);
    const settings = await tx(ctx.api, ctx.actor!, async (client) => {
      await projectOf(client, projectId);
      await authorize(client, projectId, 'config.write');
      const row = await readRow(client, projectId, true);
      const current = toSettings(projectId, row);
      if (current.version !== input.expectedVersion)
        throw new StorageError('VERSION_CONFLICT');
      const { password, expectedVersion: _version, ...fields } = input;
      if (fields.baseUrl !== undefined) {
        const parsed = new URL(fields.baseUrl);
        if (
          !['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash
        )
          throw new ApiError(
            'VALIDATION_ERROR',
            '禅道地址只能是 http(s)://主机[:端口][/路径]，不能带账号密码、查询参数或 #。',
            422,
          );
      }
      const document = {
        enabled: fields.enabled ?? current.enabled,
        baseUrl:
          fields.baseUrl !== undefined
            ? normalizeBaseUrl(fields.baseUrl)
            : current.baseUrl,
        account: fields.account ?? current.account,
        productId: fields.productId ?? current.productId,
        moduleId:
          fields.moduleId !== undefined ? fields.moduleId : current.moduleId,
        openedBuild: fields.openedBuild ?? current.openedBuild,
        developerAccount:
          fields.developerAccount !== undefined
            ? fields.developerAccount || null
            : current.developerAccount,
        productOwnerAccount:
          fields.productOwnerAccount !== undefined
            ? fields.productOwnerAccount || null
            : current.productOwnerAccount,
      };
      // The saved password is only ever sent to the address and account it
      // was entered for: pointing the integration elsewhere needs it again.
      const retargeted =
        document.baseUrl !== current.baseUrl ||
        document.account !== current.account;
      if (retargeted && !password && row?.credential_id)
        throw new ApiError(
          'VALIDATION_ERROR',
          '改了禅道地址或账号，需要重新填写密码。',
          422,
        );
      if (
        document.enabled &&
        (!document.baseUrl ||
          !document.account ||
          !document.productId ||
          (!password && !row?.credential_id))
      )
        throw new ApiError(
          'VALIDATION_ERROR',
          '启用禅道需要填齐地址、账号、密码和产品 ID。',
          422,
        );
      let credential = {
        id: row?.credential_id ?? null,
        ciphertext: row?.password_ciphertext ?? null,
        nonce: row?.password_nonce ?? null,
        tag: row?.password_tag ?? null,
        keyVersion: row?.password_key_version ?? null,
      };
      if (password) {
        const id = randomUUID();
        const envelope = ctx.api.vault.encrypt(password, {
          projectId,
          secretId: id,
          purpose: PURPOSE,
        });
        credential = {
          id,
          ciphertext: envelope.ciphertext,
          nonce: envelope.nonce,
          tag: envelope.authTag,
          keyVersion: envelope.keyVersion,
        };
      }
      const saved = await client.query(
        `INSERT INTO project_integrations(project_id,kind,document,credential_id,password_ciphertext,password_nonce,password_tag,password_key_version,version,updated_by)
         VALUES($1,'zentao',$2,$3,$4,$5,$6,$7,1,actor_id())
         ON CONFLICT(project_id,kind) DO UPDATE SET document=EXCLUDED.document,
           credential_id=EXCLUDED.credential_id,password_ciphertext=EXCLUDED.password_ciphertext,
           password_nonce=EXCLUDED.password_nonce,password_tag=EXCLUDED.password_tag,
           password_key_version=EXCLUDED.password_key_version,
           version=project_integrations.version+1,updated_by=actor_id(),updated_at=clock_timestamp()
         WHERE project_integrations.version=$8`,
        [
          projectId,
          document,
          credential.id,
          credential.ciphertext,
          credential.nonce,
          credential.tag,
          credential.keyVersion,
          input.expectedVersion,
        ],
      );
      // A concurrent first save also ends here: the row it inserted is
      // version 1, so this one's conflict branch matches nothing.
      if (!saved.rowCount) throw new StorageError('VERSION_CONFLICT');
      await audit(
        client,
        'integration.zentao.updated',
        projectId,
        projectId,
        current.version + 1,
      );
      return toSettings(projectId, await readRow(client, projectId));
    });
    ctx.res.statusCode = 200;
    return settings;
  });

  router.post(`${path}/check`, async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projectId = ctx.params.projectId!;
    const loaded = await tx(ctx.api, ctx.actor!, async (client) => {
      await projectOf(client, projectId);
      await authorize(client, projectId, 'run');
      try {
        return await loadCredentials(ctx.api, client, projectId);
      } catch (error) {
        if (error instanceof ApiError) return null;
        throw error;
      }
    });
    ctx.res.statusCode = 200;
    if (!loaded)
      return parseContract('ZentaoCheck', {
        ok: false,
        account: null,
        productName: null,
        message: '禅道还没有启用，或地址、账号、密码、产品没有配全。',
      });
    const zentao = new ZentaoClient(loaded.credentials, ctx.api.modelTransport);
    try {
      await zentao.token();
      const product = await zentao.product(loaded.settings.productId!);
      return parseContract('ZentaoCheck', {
        ok: true,
        account: loaded.settings.account,
        productName: product.name.slice(0, 300),
        message: `已连接禅道，产品「${product.name.slice(0, 100)}」。`,
      });
    } catch (error) {
      if (!(error instanceof ZentaoError)) throw error;
      return parseContract('ZentaoCheck', {
        ok: false,
        account: loaded.settings.account,
        productName: null,
        message: error.message.slice(0, 500),
      });
    }
  });

  router.post(`${path}/sync`, async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projectId = ctx.params.projectId!;
    await tx(ctx.api, ctx.actor!, (client) => projectOf(client, projectId));
    const result = await syncZentaoStatuses(
      ctx.api,
      ctx.actor!,
      projectId,
    ).catch(zentaoFailure);
    ctx.res.statusCode = 200;
    return parseContract('ZentaoSyncResult', result);
  });

  router.post(
    '/api/v1/findings/{findingId}/zentao-draft',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const findingId = ctx.params.findingId!;
      const preview = await tx(ctx.api, ctx.actor!, async (client) => {
        const { projectId, finding, version } = await readFinding(
          client,
          findingId,
        );
        await authorize(client, projectId, 'triage');
        if (finding.externalIssue)
          throw new ApiError(
            'VERSION_CONFLICT',
            `这个问题已经提交到禅道 Bug #${finding.externalIssue.id}。`,
            409,
          );
        const settings = toSettings(
          projectId,
          await readRow(client, projectId),
        );
        if (!settings.enabled || !settings.productId)
          throw new ApiError(
            'VALIDATION_ERROR',
            '这个项目还没有启用禅道。',
            409,
          );
        const cases = finding.caseIds.length
          ? (
              await client.query<{ document: unknown }>(
                'SELECT document FROM run_cases WHERE project_id=$1 AND id = ANY($2::uuid[])',
                [projectId, finding.caseIds],
              )
            ).rows.map(
              (row) =>
                parseContract('CaseDefinition', row.document) as CaseDefinition,
            )
          : [];
        const shots = await screenshots(client, projectId, finding);
        // Where and when it was found, for whoever reads the bug.
        const runRow = (
          await client.query<{ run_id: string }>(
            'SELECT run_id FROM findings WHERE id=$1',
            [findingId],
          )
        ).rows[0]!;
        const run = await runDTO(client, projectId, runRow.run_id);
        const signIn =
          (
            await client.query<{ name: string | null }>(
              `SELECT v.document->>'name' AS name FROM runs r
               JOIN auth_profile_versions v ON v.project_id=r.project_id
                 AND v.auth_profile_id=r.auth_profile_id AND v.version=r.auth_profile_version
               WHERE r.project_id=$1 AND r.id=$2`,
              [projectId, runRow.run_id],
            )
          ).rows[0]?.name ?? null;
        const built = buildBugDraft({
          finding,
          cases,
          settings,
          attachmentIds: shots.map((shot) => shot.id),
          environment: {
            targetUrl: run.targetUrl,
            signIn: signIn ? signIn.slice(0, 120) : null,
            testedAt: run.createdAt,
            sessionLink: ctx.api.publicOrigin
              ? `${ctx.api.publicOrigin.replace(/\/+$/, '')}/#/workbench?runId=${run.id}`
              : null,
          },
        });
        return parseContract('ZentaoBugPreview', {
          findingId,
          expectedVersion: version,
          productId: settings.productId,
          routing: built.routing,
          routingReason: built.routingReason,
          draft: built.draft,
          attachments: shots.map((shot, i) => ({
            artifactId: shot.id,
            name: `截图${i + 1}`,
            kind: shot.kind,
          })),
        });
      });
      ctx.res.statusCode = 200;
      return preview;
    },
  );

  router.post(
    '/api/v1/findings/{findingId}/zentao-bug',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const findingId = ctx.params.findingId!;
      const input = parseContract('ZentaoBugSubmit', ctx.body);
      if (submitting.has(findingId))
        throw new ApiError(
          'VERSION_CONFLICT',
          '这个问题正在提交到禅道，请稍候。',
          409,
        );
      submitting.add(findingId);
      try {
        const loaded = await tx(ctx.api, ctx.actor!, async (client) => {
          const current = await readFinding(client, findingId, true);
          await authorize(client, current.projectId, 'triage');
          if (current.version !== input.expectedVersion)
            throw new StorageError('VERSION_CONFLICT');
          if (current.finding.externalIssue)
            throw new ApiError(
              'VERSION_CONFLICT',
              `这个问题已经提交到禅道 Bug #${current.finding.externalIssue.id}。`,
              409,
            );
          // One claim per finding, across API processes: a bug ZenTao already
          // created for it is linked again, never filed twice.
          const { settings, credentials } = await loadCredentials(
            ctx.api,
            client,
            current.projectId,
          );
          const claim = (
            await client.query<{
              status: string;
              bug_id: string | null;
              base_url: string | null;
              recent: boolean;
              stale: boolean;
            }>(
              `SELECT status, bug_id, base_url,
                      claimed_at > clock_timestamp() - interval '5 minutes' AS recent,
                      claimed_at <= clock_timestamp() - interval '30 minutes' AS stale
               FROM zentao_submissions WHERE project_id=$1 AND finding_id=$2 FOR UPDATE`,
              [current.projectId, findingId],
            )
          ).rows[0];
          if (claim?.status === 'creating' && claim.recent)
            throw new ApiError(
              'VERSION_CONFLICT',
              '这个问题正在提交到禅道，请稍候再刷新。',
              409,
            );
          if (claim?.status === 'uncertain' && !claim.stale)
            throw new ApiError(
              'VERSION_CONFLICT',
              '上一次提交没有收到禅道的答复，Bug 可能已经建成。请先到禅道核对；确实没有的话，30 分钟后可以再提交。',
              409,
            );
          const notes: string[] = [];
          if (claim?.status === 'uncertain')
            notes.push(
              '上一次提交没有收到禅道的答复，可能已有一个相同的 Bug，请在禅道核对',
            );
          // A bug number is only reused against the ZenTao it was filed at.
          const sameZentao = claim?.base_url === credentials.baseUrl;
          const existingBugId =
            claim?.status === 'created' && sameZentao ? claim.bug_id : null;
          if (claim?.status === 'created' && !sameZentao)
            notes.push(
              `这个问题之前在另一个禅道（${claim.base_url ?? '地址未知'}）建过 Bug #${claim.bug_id} 但没关联上，请人工处理`,
            );
          const attempt = randomUUID();
          if (!existingBugId)
            await client.query(
              `INSERT INTO zentao_submissions(project_id,finding_id,status,attempt,base_url) VALUES($1,$2,'creating',$3,$4)
               ON CONFLICT(project_id,finding_id) DO UPDATE SET status='creating', bug_id=NULL,
                 attempt=EXCLUDED.attempt, base_url=EXCLUDED.base_url, claimed_at=clock_timestamp()`,
              [current.projectId, findingId, attempt, credentials.baseUrl],
            );
          const allowed = await screenshots(
            client,
            current.projectId,
            current.finding,
          );
          const chosen = input.draft.attachmentIds.map((id) => {
            const artifact = allowed.find((shot) => shot.id === id);
            if (!artifact)
              throw new ApiError(
                'VALIDATION_ERROR',
                '附件只能是这个问题的截图。',
                422,
              );
            return artifact;
          });
          return {
            current,
            settings,
            credentials,
            chosen,
            existingBugId,
            attempt,
            notes,
          };
        });
        // Only this attempt's claim is touched: a newer attempt that took
        // over a stale claim keeps it.
        const settle = (sql: string, extra: unknown[] = []) =>
          tx(ctx.api, ctx.actor!, (client) =>
            client.query(sql, [
              loaded.current.projectId,
              findingId,
              loaded.attempt,
              ...extra,
            ]),
          ).catch(() => undefined);
        const draft: ZentaoBugDraft = {
          ...input.draft,
          title: stripLocalPaths(input.draft.title).slice(0, 255),
          steps: stripLocalPaths(input.draft.steps),
        };
        const zentao = new ZentaoClient(
          loaded.credentials,
          ctx.api.modelTransport,
        );
        const attachmentErrors: string[] = [...loaded.notes];
        let created: { id: string };
        if (loaded.existingBugId) {
          // An earlier attempt created this bug but did not get to link it.
          created = { id: loaded.existingBugId };
          attachmentErrors.push(
            `上一次提交已在禅道创建 Bug #${loaded.existingBugId}，这次只补上关联；附件和指派请在禅道核对`,
          );
        } else {
          // Sign in first: a failure here certainly filed nothing.
          try {
            await zentao.token();
          } catch (error) {
            await settle(
              "DELETE FROM zentao_submissions WHERE project_id=$1 AND finding_id=$2 AND attempt=$3 AND status='creating'",
            );
            zentaoFailure(error);
          }
          try {
            created = await zentao.createBug(loaded.settings.productId!, draft);
          } catch (error) {
            if (error instanceof ZentaoError && error.maybeSent) {
              // The bug may exist: never file again blindly.
              await settle(
                "UPDATE zentao_submissions SET status='uncertain', claimed_at=clock_timestamp() WHERE project_id=$1 AND finding_id=$2 AND attempt=$3",
              );
              throw new ApiError(
                'SERVICE_UNAVAILABLE',
                '没有收到禅道的答复，Bug 可能已经建成。请先到禅道核对；确实没有的话，30 分钟后可以再提交。',
                502,
              );
            }
            await settle(
              "DELETE FROM zentao_submissions WHERE project_id=$1 AND finding_id=$2 AND attempt=$3 AND status='creating'",
            );
            zentaoFailure(error);
          }
          await settle(
            "UPDATE zentao_submissions SET status='created', bug_id=$4 WHERE project_id=$1 AND finding_id=$2 AND attempt=$3",
            [created.id],
          );
        }
        const files: Array<{ name: string; mediaType: string; bytes: Buffer }> =
          [];
        for (const [i, artifact] of (loaded.existingBugId
          ? []
          : loaded.chosen
        ).entries()) {
          try {
            const bytes = await ctx.api.artifacts.get(
              artifact.projectId,
              artifact.runId,
              artifact.id,
            );
            const type = imageType(bytes);
            if (
              !type ||
              createHash('sha256').update(bytes).digest('hex') !==
                artifact.sha256
            ) {
              attachmentErrors.push(`截图${i + 1} 内容校验失败，没有上传`);
              continue;
            }
            files.push({
              name: `截图${i + 1}.${type.ext}`,
              mediaType: type.mediaType,
              bytes,
            });
          } catch {
            attachmentErrors.push(`截图${i + 1} 读取失败，没有上传`);
          }
        }
        attachmentErrors.push(...(await zentao.attach(created.id, files)));
        // The REST create may ignore fields it does not document; say so
        // instead of pretending the bug was assigned.
        if (!loaded.existingBugId)
          try {
            const check = await zentao.bug(created.id);
            if (draft.assignedTo && check.assignedTo !== draft.assignedTo)
              attachmentErrors.push(
                `指派给 ${draft.assignedTo} 没有生效，请在禅道里手动指派`,
              );
            if (draft.moduleId && check.module !== draft.moduleId)
              attachmentErrors.push(
                `所属模块 ${draft.moduleId} 没有生效，请在禅道里手动修改`,
              );
          } catch {
            attachmentErrors.push(
              '提交后没能回查 Bug，请在禅道里核对指派人和模块',
            );
          }
        const updated = await tx(ctx.api, ctx.actor!, async (client) => {
          // The bug exists now, so it is recorded even if the finding moved on,
          // but a link made meanwhile is never overwritten.
          const current = await readFinding(client, findingId, true);
          await client.query(
            `DELETE FROM zentao_submissions WHERE project_id=$1 AND finding_id=$2
               AND (attempt=$3 OR (status='created' AND bug_id=$4))`,
            [current.projectId, findingId, loaded.attempt, created.id],
          );
          if (current.finding.externalIssue) return current.finding;
          const finding = parseContract('Finding', {
            ...current.finding,
            version: current.version + 1,
            externalIssue: {
              system: 'zentao',
              id: created.id,
              url: await zentao
                .viewUrl(created.id)
                .catch(() => bugUrl(loaded.credentials.baseUrl, created.id)),
              status: 'active',
              resolution: null,
              submittedAt: new Date().toISOString(),
              syncedAt: null,
              ...(attachmentErrors.length
                ? {
                    attachmentErrors: attachmentErrors
                      .slice(0, 10)
                      .map((e) => e.slice(0, 300)),
                  }
                : {}),
            },
          });
          await client.query(
            'UPDATE findings SET version=version+1, document=$2 WHERE id=$1',
            [findingId, finding],
          );
          await appendEvent(
            client,
            current.projectId,
            current.runId,
            'finding.updated',
            finding,
          );
          await audit(
            client,
            'finding.zentao_submitted',
            findingId,
            current.projectId,
            finding.version,
          );
          return finding;
        });
        ctx.res.statusCode = 200;
        return updated;
      } finally {
        submitting.delete(findingId);
      }
    },
  );
}
