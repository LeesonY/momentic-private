import { randomUUID } from 'node:crypto';
import { parseContract } from '@localqa/contracts';
import type { NotificationSettings } from '@localqa/contracts';
import { StorageError, audit, authorize, runDTO } from '@localqa/storage';
import { requireAuth } from '../auth.js';
import { ApiError } from '../errors.js';
import type { Router } from '../router.js';
import type { ApiContext, RequestContext } from '../types.js';
import { tx, type TxClient } from '../tx.js';
import {
  finishedReminder,
  questionReminder,
  sendReminder,
  sessionLink,
  webhookProblem,
  type NotifyChannel,
  type Reminder,
} from '../notify.js';

const PURPOSE = 'im_webhook';
/** Reminders claimed per project and kind each tick. */
const TICK_LIMIT = 10;
type Row = {
  project_id: string;
  document: Record<string, unknown>;
  version: number;
  updated_at: Date;
  credential_id: string | null;
  password_ciphertext: Buffer | null;
  password_nonce: Buffer | null;
  password_tag: Buffer | null;
  password_key_version: number | null;
};
const COLUMNS =
  'project_id,document,version,updated_at,credential_id,password_ciphertext,password_nonce,password_tag,password_key_version';

async function readRow(
  client: TxClient,
  projectId: string,
  lock = false,
): Promise<Row | null> {
  return (
    (
      await client.query<Row>(
        `SELECT ${COLUMNS} FROM project_integrations WHERE project_id=$1 AND kind='im_webhook'${lock ? ' FOR UPDATE' : ''}`,
        [projectId],
      )
    ).rows[0] ?? null
  );
}

function toSettings(projectId: string, row: Row | null): NotificationSettings {
  return parseContract('NotificationSettings', {
    enabled: false,
    channel: null,
    notifyFinished: true,
    notifyQuestions: true,
    hasSecret: false,
    ...(row?.document ?? {}),
    projectId,
    hasWebhook: Boolean(row?.credential_id),
    version: row?.version ?? 0,
  });
}

/** The robot URL and secret, opened only to send. */
function unseal(
  api: ApiContext,
  projectId: string,
  row: Row,
): { url: string; secret: string | null } | null {
  if (
    !row.credential_id ||
    !row.password_ciphertext ||
    !row.password_nonce ||
    !row.password_tag ||
    !row.password_key_version
  )
    return null;
  const sealed = JSON.parse(
    api.vault.decrypt(
      {
        ciphertext: row.password_ciphertext,
        nonce: row.password_nonce,
        authTag: row.password_tag,
        keyVersion: row.password_key_version,
      },
      { projectId, secretId: row.credential_id, purpose: PURPOSE },
    ),
  ) as { url?: unknown; secret?: unknown };
  return typeof sealed.url === 'string'
    ? {
        url: sealed.url,
        secret:
          typeof sealed.secret === 'string' && sealed.secret
            ? sealed.secret
            : null,
      }
    : null;
}

export function registerNotificationRoutes(router: Router): void {
  const path = '/api/v1/projects/{projectId}/integrations/notifications';

  router.get(path, async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projectId = ctx.params.projectId!;
    const settings = await tx(ctx.api, ctx.actor!, async (client) => {
      if (
        !(await client.query('SELECT 1 FROM projects WHERE id=$1', [projectId]))
          .rowCount
      )
        throw new StorageError('NOT_FOUND');
      return toSettings(projectId, await readRow(client, projectId));
    });
    ctx.res.statusCode = 200;
    return settings;
  });

  router.put(path, async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projectId = ctx.params.projectId!;
    const input = parseContract('NotificationSettingsUpdate', ctx.body);
    const settings = await tx(ctx.api, ctx.actor!, async (client) => {
      if (
        !(await client.query('SELECT 1 FROM projects WHERE id=$1', [projectId]))
          .rowCount
      )
        throw new StorageError('NOT_FOUND');
      await authorize(client, projectId, 'config.write');
      const row = await readRow(client, projectId, true);
      const current = toSettings(projectId, row);
      if (current.version !== input.expectedVersion)
        throw new StorageError('VERSION_CONFLICT');
      const old = row ? unseal(ctx.api, projectId, row) : null;
      const channel = (input.channel ??
        current.channel) as NotifyChannel | null;
      if (input.clearWebhook && input.webhookUrl)
        throw new ApiError(
          'VALIDATION_ERROR',
          '不能同时填写和清除机器人地址。',
          422,
        );
      const url = input.clearWebhook
        ? null
        : (input.webhookUrl ?? old?.url ?? null);
      // A signing secret belongs to a robot: no robot, no secret.
      const secret = !url
        ? null
        : input.secret !== undefined
          ? input.secret.trim() || null
          : (old?.secret ?? null);
      const enabled = input.enabled ?? current.enabled;
      if (input.webhookUrl && !channel)
        throw new ApiError(
          'VALIDATION_ERROR',
          '请先选择渠道，再填写机器人地址。',
          422,
        );
      if (enabled && (!channel || !url))
        throw new ApiError(
          'VALIDATION_ERROR',
          '启用提醒需要选择渠道并填写机器人地址。',
          422,
        );
      if (channel && url) {
        const problem = webhookProblem(channel, url);
        if (problem)
          throw new ApiError(
            'VALIDATION_ERROR',
            input.webhookUrl
              ? problem
              : `已保存的机器人地址和所选渠道不符：${problem}请重新填写地址，或先点「清除」。`,
            422,
          );
      }
      const document = {
        enabled,
        channel,
        notifyFinished: input.notifyFinished ?? current.notifyFinished,
        notifyQuestions: input.notifyQuestions ?? current.notifyQuestions,
        hasSecret: Boolean(secret),
      };
      let sealed: {
        id: string;
        ciphertext: Buffer;
        nonce: Buffer;
        tag: Buffer;
        keyVersion: number;
      } | null = null;
      if (url) {
        const id = randomUUID();
        const envelope = ctx.api.vault.encrypt(
          JSON.stringify({ url, secret }),
          {
            projectId,
            secretId: id,
            purpose: PURPOSE,
          },
        );
        sealed = {
          id,
          ciphertext: envelope.ciphertext,
          nonce: envelope.nonce,
          tag: envelope.authTag,
          keyVersion: envelope.keyVersion,
        };
      }
      const saved = await client.query(
        `INSERT INTO project_integrations(project_id,kind,document,credential_id,password_ciphertext,password_nonce,password_tag,password_key_version,version,updated_by)
         VALUES($1,'im_webhook',$2,$3,$4,$5,$6,$7,1,actor_id())
         ON CONFLICT(project_id,kind) DO UPDATE SET document=EXCLUDED.document,
           credential_id=EXCLUDED.credential_id,password_ciphertext=EXCLUDED.password_ciphertext,
           password_nonce=EXCLUDED.password_nonce,password_tag=EXCLUDED.password_tag,
           password_key_version=EXCLUDED.password_key_version,
           version=project_integrations.version+1,updated_by=actor_id(),updated_at=clock_timestamp()
         WHERE project_integrations.version=$8`,
        [
          projectId,
          document,
          sealed?.id ?? null,
          sealed?.ciphertext ?? null,
          sealed?.nonce ?? null,
          sealed?.tag ?? null,
          sealed?.keyVersion ?? null,
          input.expectedVersion,
        ],
      );
      if (!saved.rowCount) throw new StorageError('VERSION_CONFLICT');
      await audit(
        client,
        'integration.notifications.updated',
        projectId,
        projectId,
        current.version + 1,
      );
      return toSettings(projectId, await readRow(client, projectId));
    });
    ctx.res.statusCode = 200;
    return settings;
  });

  router.post(`${path}/test`, async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projectId = ctx.params.projectId!;
    const robot = await tx(ctx.api, ctx.actor!, async (client) => {
      if (
        !(await client.query('SELECT 1 FROM projects WHERE id=$1', [projectId]))
          .rowCount
      )
        throw new StorageError('NOT_FOUND');
      // A test message lands in a team chat: same right as changing the robot.
      await authorize(client, projectId, 'config.write');
      const row = await readRow(client, projectId);
      const settings = toSettings(projectId, row);
      const opened = row ? unseal(ctx.api, projectId, row) : null;
      return settings.channel && opened
        ? { channel: settings.channel as NotifyChannel, ...opened }
        : null;
    });
    ctx.res.statusCode = 200;
    if (!robot)
      return parseContract('NotificationTestResult', {
        ok: false,
        message: '还没有选择渠道或填写机器人地址。',
      });
    const result = await sendReminder(
      robot.channel,
      robot.url,
      robot.secret,
      {
        title: 'LocalQA 测试消息',
        lines: ['会话提醒已接通：会话完成或主 AI 提问时会发到这个群。'],
        link: null,
      },
      ctx.api.modelTransport,
    );
    return parseContract('NotificationTestResult', result);
  });
}

/**
 * Sends reminders for sessions that finished (since reminders were set up,
 * within a day) and for unanswered questions. Each is claimed in
 * notification_deliveries first, so a reminder goes out at most once.
 */
export async function tickNotifications(api: ApiContext): Promise<void> {
  const rows = await api.db.actor(
    api.adminActor,
    async (client) =>
      (
        await client.query<Row>(
          `SELECT ${COLUMNS} FROM project_integrations
         WHERE kind='im_webhook' AND (document->>'enabled')::boolean IS TRUE`,
        )
      ).rows,
  );
  for (const row of rows) {
    const projectId = row.project_id;
    const settings = toSettings(projectId, row);
    let robot: { url: string; secret: string | null } | null = null;
    try {
      robot = unseal(api, projectId, row);
    } catch {
      robot = null;
    }
    if (!robot || !settings.channel) continue;
    const claimed = await api.db.actor(api.adminActor, async (client) => {
      const out: Array<{
        runId: string;
        event: string;
        ref: string;
        reminder: Reminder;
      }> = [];
      const claim = async (runId: string, event: string, ref: string) =>
        Boolean(
          (
            await client.query(
              `INSERT INTO notification_deliveries(project_id,run_id,event,ref,status)
               VALUES($1,$2,$3,$4,'sending') ON CONFLICT DO NOTHING RETURNING run_id`,
              [projectId, runId, event, ref],
            )
          ).rowCount,
        );
      if (settings.notifyFinished) {
        const finished = (
          await client.query<{ id: string }>(
            `SELECT r.id FROM runs r
             WHERE r.project_id=$1 AND r.status IN ('completed','failed')
               AND r.updated_at > $2 AND r.updated_at > clock_timestamp() - interval '1 day'
               AND run_visible(r.project_id,r.id)
               AND NOT EXISTS (SELECT 1 FROM notification_deliveries d
                 WHERE d.project_id=r.project_id AND d.run_id=r.id AND d.event='run.finished')
             ORDER BY r.updated_at LIMIT $3`,
            [projectId, row.updated_at, TICK_LIMIT],
          )
        ).rows;
        for (const { id } of finished) {
          if (!(await claim(id, 'run.finished', ''))) continue;
          const run = await runDTO(client, projectId, id);
          out.push({
            runId: id,
            event: 'run.finished',
            ref: '',
            reminder: finishedReminder({
              ...run,
              link: sessionLink(api.publicOrigin, id),
            }),
          });
        }
      }
      if (settings.notifyQuestions) {
        const questions = (
          await client.query<{
            id: string;
            run_id: string;
            document: { prompt?: string; options?: string[] };
          }>(
            `SELECT i.id, i.run_id, i.document FROM input_requests i
             JOIN runs r ON r.project_id=i.project_id AND r.id=i.run_id
             WHERE i.project_id=$1 AND i.document->>'status'='pending'
               AND (i.document->>'expiresAt' IS NULL
                 OR (i.document->>'expiresAt')::timestamptz > clock_timestamp())
               AND r.status NOT IN ('completed','failed','cancelled')
               AND run_visible(i.project_id,i.run_id)
               AND NOT EXISTS (SELECT 1 FROM notification_deliveries d
                 WHERE d.project_id=i.project_id AND d.run_id=i.run_id
                   AND d.event='input.requested' AND d.ref=i.id::text)
             LIMIT $2`,
            [projectId, TICK_LIMIT],
          )
        ).rows;
        for (const question of questions) {
          if (!(await claim(question.run_id, 'input.requested', question.id)))
            continue;
          const run = await runDTO(client, projectId, question.run_id);
          out.push({
            runId: question.run_id,
            event: 'input.requested',
            ref: question.id,
            reminder: questionReminder({
              title: run.title ?? null,
              prompt: String(question.document.prompt ?? ''),
              options: Array.isArray(question.document.options)
                ? question.document.options.map(String)
                : [],
              link: sessionLink(api.publicOrigin, question.run_id),
            }),
          });
        }
      }
      return out;
    });
    for (const item of claimed) {
      const result = await sendReminder(
        settings.channel as NotifyChannel,
        robot.url,
        robot.secret,
        item.reminder,
        api.modelTransport,
      );
      await api.db.actor(api.adminActor, (client) =>
        client.query(
          `UPDATE notification_deliveries SET status=$5, detail=$6
           WHERE project_id=$1 AND run_id=$2 AND event=$3 AND ref=$4`,
          [
            projectId,
            item.runId,
            item.event,
            item.ref,
            result.ok ? 'sent' : 'failed',
            result.message.slice(0, 500),
          ],
        ),
      );
    }
  }
}
