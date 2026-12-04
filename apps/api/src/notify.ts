/**
 * Group-bot reminders: WeCom (企业微信), DingTalk (钉钉) and Feishu/Lark (飞书)
 * custom robots. Only the robots' own HTTPS hosts are accepted, so a stored
 * URL cannot point the API at anything else.
 */
import { createHmac } from 'node:crypto';

export type NotifyChannel = 'wecom' | 'dingtalk' | 'feishu';

const HOSTS: Record<NotifyChannel, readonly string[]> = {
  wecom: ['qyapi.weixin.qq.com'],
  dingtalk: ['oapi.dingtalk.com'],
  feishu: ['open.feishu.cn', 'open.larksuite.com'],
};
export const CHANNEL_LABEL: Record<NotifyChannel, string> = {
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
};

/** Null when the URL is a robot webhook of that channel, else why not. */
export function webhookProblem(
  channel: NotifyChannel,
  url: string,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '机器人地址格式不对。';
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
    return '机器人地址必须是 https 地址。';
  if (parsed.port) return '机器人地址不能指定端口。';
  if (!HOSTS[channel].includes(parsed.hostname))
    return `这不是${CHANNEL_LABEL[channel]}机器人的地址（应为 ${HOSTS[channel].join(' 或 ')}）。`;
  return null;
}

/** Long opaque strings (keys, tokens, signatures) never echo back. */
export const scrubToken = (text: string): string =>
  text.replace(/[A-Za-z0-9_\-+/=]{20,}/g, '***');

export interface Reminder {
  title: string;
  lines: string[];
  link: string | null;
}

/** The request a channel expects, signed when a secret is set. */
export function robotRequest(
  channel: NotifyChannel,
  url: string,
  secret: string | null,
  reminder: Reminder,
  now = Date.now(),
): { url: string; body: Record<string, unknown> } {
  const text = [
    reminder.title,
    ...reminder.lines,
    ...(reminder.link ? [reminder.link] : []),
  ].join('\n');
  if (channel === 'wecom')
    return {
      url,
      body: {
        msgtype: 'markdown',
        markdown: {
          content: [
            `**${reminder.title}**`,
            ...reminder.lines,
            ...(reminder.link ? [`[打开会话](${reminder.link})`] : []),
          ].join('\n'),
        },
      },
    };
  if (channel === 'dingtalk') {
    let target = url;
    if (secret) {
      const sign = createHmac('sha256', secret)
        .update(`${now}\n${secret}`)
        .digest('base64');
      const signed = new URL(url);
      signed.searchParams.set('timestamp', String(now));
      signed.searchParams.set('sign', sign);
      target = signed.toString();
    }
    return {
      url: target,
      body: {
        msgtype: 'markdown',
        markdown: {
          title: reminder.title,
          text: [
            `### ${reminder.title}`,
            ...reminder.lines.map((line) => `- ${line}`),
            ...(reminder.link ? [`[打开会话](${reminder.link})`] : []),
          ].join('\n\n'),
        },
      },
    };
  }
  const timestamp = Math.floor(now / 1000);
  return {
    url,
    body: {
      ...(secret
        ? {
            timestamp: String(timestamp),
            sign: createHmac('sha256', `${timestamp}\n${secret}`)
              .update('')
              .digest('base64'),
          }
        : {}),
      msg_type: 'text',
      content: { text },
    },
  };
}

/** Sends one reminder; never throws, never echoes the URL or secret. */
export async function sendReminder(
  channel: NotifyChannel,
  url: string,
  secret: string | null,
  reminder: Reminder,
  transport: typeof fetch = fetch,
): Promise<{ ok: boolean; message: string }> {
  const problem = webhookProblem(channel, url);
  if (problem) return { ok: false, message: problem };
  const request = robotRequest(channel, url, secret, reminder);
  try {
    const response = await transport(request.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(request.body),
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    const data = (await response.json().catch(() => null)) as {
      errcode?: unknown;
      errmsg?: unknown;
      code?: unknown;
      msg?: unknown;
      StatusCode?: unknown;
    } | null;
    const code = data?.errcode ?? data?.code ?? data?.StatusCode;
    if (response.ok && (code === 0 || code === '0'))
      return { ok: true, message: `已发送到${CHANNEL_LABEL[channel]}群。` };
    // The robot's own words, minus anything that looks like its key.
    const reason = scrubToken(String(data?.errmsg ?? data?.msg ?? '')).slice(
      0,
      200,
    );
    return {
      ok: false,
      message: `${CHANNEL_LABEL[channel]}拒绝了消息（HTTP ${response.status}${code !== undefined ? `，错误码 ${String(code)}` : ''}）${reason ? `：${reason}` : ''}`,
    };
  } catch {
    return {
      ok: false,
      message: `连不上${CHANNEL_LABEL[channel]}，请检查服务器能否访问外网。`,
    };
  }
}

const STATUS_LABEL: Record<string, string> = {
  completed: '已完成',
  failed: '失败',
  cancelled: '已停止',
};

export function finishedReminder(run: {
  title?: string | null;
  status: string;
  stats?: {
    cases: number;
    passed: number;
    issues: number;
    blocked: number;
    findings: number;
  } | null;
  link: string | null;
}): Reminder {
  const stats = run.stats;
  return {
    title: `LocalQA 会话${STATUS_LABEL[run.status] ?? '已结束'}：${run.title?.trim() || '未命名会话'}`,
    lines: stats
      ? [
          `用例 ${stats.cases} 条：通过 ${stats.passed}，有问题 ${stats.issues}，受阻 ${stats.blocked}`,
          `发现问题 ${stats.findings} 个`,
        ]
      : [],
    link: run.link,
  };
}

export function questionReminder(input: {
  title?: string | null;
  prompt: string;
  options?: string[];
  link: string | null;
}): Reminder {
  return {
    title: `LocalQA 会话需要你回答：${input.title?.trim() || '未命名会话'}`,
    lines: [
      `问题：${input.prompt.trim().slice(0, 300)}`,
      ...(input.options?.length
        ? [`可选：${input.options.slice(0, 4).join(' / ')}`]
        : []),
    ],
    link: input.link,
  };
}

export const sessionLink = (
  origin: string | undefined,
  runId: string,
): string | null =>
  origin ? `${origin.replace(/\/+$/, '')}/#/workbench?runId=${runId}` : null;
