#!/usr/bin/env node
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'localqa-mcp', version: '1.0.0' };
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TERMINAL_RUN_STATUSES = new Set(['completed', 'cancelled', 'failed']);
const FINDING_FILTER_STATES = [
  'needs_review',
  'open',
  'fixed',
  'dismissed',
  'all',
];
const FINDING_STATE_SET = new Set(FINDING_FILTER_STATES);
const INPUT_DECISIONS = ['provide', 'approve', 'reject'];
const INPUT_DECISION_SET = new Set(INPUT_DECISIONS);
const POLL_INTERVAL_MS = 15_000;
const DEFAULT_API_REQUEST_TIMEOUT_MS = 30_000;
const REPORT_DEFAULT_MAX_CHARS = 8_000;
const HTTP_ERROR_STATUS_MESSAGES = new Map([
  [401, '未认证/密钥无效或已吊销'],
  [403, '无权限'],
  [404, '不存在或无权查看'],
  [409, '版本冲突'],
  [422, '参数不对'],
  [429, '太频繁'],
]);

function getHttpErrorStatusMessage(status) {
  return (
    HTTP_ERROR_STATUS_MESSAGES.get(status) ??
    (status >= 500 && status < 600 ? '服务暂不可用' : '')
  );
}

const RETEST_OUTCOME_LABELS = {
  fixed: '已修复（没再复现）',
  recurred: '仍能复现',
  inconclusive: '没有结论',
  pending: '复测中',
  not_run: '没复测',
};

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
};

const MUTATING_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
};

class McpToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'McpToolError';
  }
}

class ApiRequestTimeoutError extends McpToolError {
  constructor(timeoutMs) {
    super('请求 LocalQA 接口超时');
    this.timeoutMs = timeoutMs;
  }
}

function defaultSleep(ms) {
  return delay(ms);
}

export function isPrivateIpv4(hostname) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isLocalHostname(hostname) {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

function validateApiBaseUrl(rawUrl, allowPrivateHttp) {
  let base;
  try {
    base = new URL(rawUrl || '');
  } catch {
    throw new McpToolError('LOCALQA_API_BASE_URL 必须是合法的 HTTP(S) URL');
  }
  if (
    !['https:', 'http:'].includes(base.protocol) ||
    base.username ||
    base.password
  ) {
    throw new McpToolError(
      'LOCALQA_API_BASE_URL 必须是无账号密码的 HTTP(S) URL',
    );
  }
  if (base.protocol === 'http:') {
    const allowedLocal = isLocalHostname(base.hostname);
    const allowedPrivate =
      allowPrivateHttp === true && isPrivateIpv4(base.hostname);
    if (!allowedLocal && !allowedPrivate) {
      throw new McpToolError(
        'LOCALQA_API_BASE_URL 仅允许 HTTPS 或本机 HTTP（私有网段 HTTP 需设置 LOCALQA_ALLOW_PRIVATE_HTTP=1）',
      );
    }
  }
  return base;
}

function resolveWebUrl(rawWebUrl, apiBaseUrl) {
  if (rawWebUrl?.trim()) {
    let parsed;
    try {
      parsed = new URL(rawWebUrl.trim());
    } catch {
      throw new McpToolError('LOCALQA_WEB_URL 必须是合法的 HTTP(S) URL');
    }
    if (
      !['https:', 'http:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    ) {
      throw new McpToolError('LOCALQA_WEB_URL 必须是无账号密码的 HTTP(S) URL');
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  }
  const cleanPath = apiBaseUrl.pathname
    .replace(/\/+$/, '')
    .replace(/\/api\/v1$/, '');
  return `${apiBaseUrl.origin}${cleanPath}`;
}

function validateHttpUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpToolError(`${label} 必须是合法的 HTTP(S) URL`);
  }
  if (
    !['https:', 'http:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    throw new McpToolError(`${label} 必须是无账号密码的 HTTP(S) URL`);
  }
  return parsed.toString();
}

function assertUuid(value, label) {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new McpToolError(`${label} 必须是合法的 UUID`);
  }
  return value.trim();
}

async function readSecretToken(env) {
  const inline = env.LOCALQA_API_TOKEN?.trim();
  const file = env.LOCALQA_API_TOKEN_FILE?.trim();
  if (Boolean(inline) === Boolean(file)) {
    throw new McpToolError(
      '请配置且仅配置 LOCALQA_API_TOKEN 或 LOCALQA_API_TOKEN_FILE 其中之一',
    );
  }
  if (inline) return inline;
  if (!isAbsolute(file)) {
    throw new McpToolError('LOCALQA_API_TOKEN_FILE 必须是绝对路径');
  }
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new McpToolError(
      '无法安全打开 LOCALQA_API_TOKEN_FILE（文件必须存在且不能为符号链接）',
    );
  }
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size < 1 ||
      stat.size > 2000 ||
      (process.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 ||
          (typeof process.getuid === 'function' &&
            stat.uid !== process.getuid())))
    ) {
      throw new McpToolError(
        'LOCALQA_API_TOKEN_FILE 权限不安全（需当前用户独享且权限不超过 0600）',
      );
    }
    const token = (await handle.readFile('utf8')).trim();
    if (!token) {
      throw new McpToolError('LOCALQA_API_TOKEN_FILE 内容为空');
    }
    return token;
  } finally {
    await handle.close();
  }
}

async function resolveConfig(env) {
  const allowPrivateHttp = env.LOCALQA_ALLOW_PRIVATE_HTTP === '1';
  const apiBaseUrl = validateApiBaseUrl(
    env.LOCALQA_API_BASE_URL ?? '',
    allowPrivateHttp,
  );
  const projectId = assertUuid(
    env.LOCALQA_PROJECT_ID ?? '',
    'LOCALQA_PROJECT_ID',
  );
  const token = await readSecretToken(env);
  const defaultTargetUrl = env.LOCALQA_DEFAULT_TARGET_URL?.trim()
    ? validateHttpUrl(
        env.LOCALQA_DEFAULT_TARGET_URL.trim(),
        'LOCALQA_DEFAULT_TARGET_URL',
      )
    : undefined;
  const environmentId = env.LOCALQA_ENVIRONMENT_ID?.trim()
    ? assertUuid(env.LOCALQA_ENVIRONMENT_ID.trim(), 'LOCALQA_ENVIRONMENT_ID')
    : undefined;
  const authProfileId = env.LOCALQA_AUTH_PROFILE_ID?.trim()
    ? assertUuid(env.LOCALQA_AUTH_PROFILE_ID.trim(), 'LOCALQA_AUTH_PROFILE_ID')
    : undefined;
  const webUrl = resolveWebUrl(env.LOCALQA_WEB_URL, apiBaseUrl);

  return {
    apiBaseUrl,
    projectId,
    token,
    defaultTargetUrl,
    environmentId,
    authProfileId,
    webUrl,
  };
}

function scrubSecrets(input, secrets) {
  let output = String(input ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  return output;
}

function compactText(value, maxLen) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function describeFindingOrigin(finding) {
  const parts = [];
  if (finding.recurrenceOf) {
    parts.push(`复发问题（原问题 ${finding.recurrenceOf}）`);
  }
  if (finding.knownFindingId) {
    parts.push(`已知问题（关联 ${finding.knownFindingId}）`);
  }
  if (finding.duplicateOf) {
    parts.push(`重复问题（同 ${finding.duplicateOf}）`);
  }
  return parts.length > 0 ? parts.join('；') : '新发现';
}

function describeZentaoIssue(externalIssue) {
  if (!externalIssue || !externalIssue.id) {
    return '未关联';
  }
  const meta = [externalIssue.status, externalIssue.resolution]
    .filter(Boolean)
    .join('/');
  return `#${externalIssue.id}${meta ? ` (${meta})` : ''}`;
}

function formatReport(report, runId, webUrl, maxChars) {
  const limit = Math.min(
    REPORT_DEFAULT_MAX_CHARS,
    Math.max(500, maxChars ?? REPORT_DEFAULT_MAX_CHARS),
  );
  const run = report?.run ?? {};
  const summary = report?.summary ?? {};
  const session = report?.session ?? {};
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const cases = Array.isArray(report?.cases) ? report.cases : [];
  const retests = Array.isArray(session?.retests) ? session.retests : [];
  const coverageGaps = [
    ...new Set([
      ...(Array.isArray(report?.coverageGaps) ? report.coverageGaps : []),
      ...(Array.isArray(session?.coverageGaps) ? session.coverageGaps : []),
    ]),
  ];
  const assumptions = Array.isArray(session?.assumptions)
    ? session.assumptions
    : [];
  const warnings = Array.isArray(report?.warnings) ? report.warnings : [];

  const title = run.title ?? session.title ?? '（未命名会话）';
  const effectiveRunId = run.id ?? runId;
  const headerLines = [
    `# 测试报告：${title}`,
    `- 会话 ID: ${effectiveRunId}`,
    `- 状态: ${run.status ?? 'unknown'}（结束原因: ${run.terminationReason ?? '无'}）`,
    `- 网页链接: ${webUrl}/#/workbench?runId=${effectiveRunId}`,
    `- 用例统计: 计划 ${summary.planned ?? cases.length} / 通过 ${summary.passed ?? 0} / 发现问题 ${summary.issueFound ?? 0} / 阻塞 ${summary.blocked ?? 0} / 无结论 ${summary.inconclusive ?? 0} / 未执行 ${summary.notRun ?? 0}`,
  ];
  if (session.summary?.trim()) {
    headerLines.push(`- 会话总结: ${compactText(session.summary, 400)}`);
  }

  const renderSection = (heading, items, itemBudget, sectionBudget) => {
    const lines = [`## ${heading}`];
    if (items.length === 0) {
      lines.push('无');
      return lines.join('\n');
    }
    let used = lines[0].length;
    for (let i = 0; i < items.length; i++) {
      const rendered = compactText(items[i], itemBudget);
      if (used + rendered.length + 1 > sectionBudget && i > 0) {
        lines.push(`- …其余 ${items.length - i} 项已省略`);
        break;
      }
      lines.push(rendered);
      used += rendered.length + 1;
    }
    return lines.join('\n');
  };

  const findingItems = findings.map((f, idx) => {
    const zentao = describeZentaoIssue(f.externalIssue);
    const origin = describeFindingOrigin(f);
    return [
      `${idx + 1}. [${f.severity ?? 'unknown'}] ${compactText(f.title, 160)} (ID: ${f.id})`,
      `   期望: ${compactText(f.expected, 260)}`,
      `   实际: ${compactText(f.actual, 260)}`,
      `   来源/复发: ${origin} | 禅道号: ${zentao} | 判定: ${f.triageDisposition ?? 'open'}`,
    ].join('\n');
  });

  const renderFindingsSection = (sectionBudget) => {
    const lines = [`## 问题列表 (${findings.length})`];
    if (findingItems.length === 0) {
      lines.push('无');
      return lines.join('\n');
    }
    let used = lines[0].length;
    for (let i = 0; i < findingItems.length; i++) {
      const block = findingItems[i];
      if (used + block.length + 1 > sectionBudget && i > 0) {
        lines.push(`…其余 ${findingItems.length - i} 条问题已省略`);
        break;
      }
      lines.push(block);
      used += block.length + 1;
    }
    return lines.join('\n');
  };

  const caseLines = cases.map((entry) => {
    const caseTitle =
      entry?.definition?.title ?? entry?.definition?.id ?? '未命名用例';
    const outcome = entry?.outcome ?? 'unknown';
    const note = entry?.verdict?.summary
      ? ` — ${compactText(entry.verdict.summary, 140)}`
      : '';
    return `- [${outcome}] ${compactText(caseTitle, 140)}${note}`;
  });

  const retestLines = retests.map((r) => {
    const label = RETEST_OUTCOME_LABELS[r.outcome] ?? r.outcome;
    const recur = r.recurrenceFindingId
      ? `（本次复发问题: ${r.recurrenceFindingId}）`
      : '';
    return `- ${compactText(r.title, 140)} (${r.findingId}): ${label}${recur}`;
  });

  const gapLines = coverageGaps.map((g) => `- ${compactText(g, 240)}`);
  const assumptionLines = assumptions.map((a) => `- ${compactText(a, 200)}`);
  const warningLines = warnings.map((w) => `- ${compactText(w, 160)}`);

  const sections = [
    headerLines.join('\n'),
    renderFindingsSection(Math.floor(limit * 0.38)),
    // Model failures and budget stops explain blocked or missing cases.
    ...(warningLines.length
      ? [
          renderSection(
            `警告 (${warnings.length})`,
            warningLines,
            160,
            Math.floor(limit * 0.08),
          ),
        ]
      : []),
    renderSection(
      `用例结论 (${cases.length})`,
      caseLines,
      300,
      Math.floor(limit * 0.22),
    ),
    renderSection(
      `复测结果 (${retests.length})`,
      retestLines,
      260,
      Math.floor(limit * 0.12),
    ),
    renderSection(
      `覆盖缺口 (${coverageGaps.length})`,
      gapLines,
      260,
      Math.floor(limit * 0.1),
    ),
    renderSection(
      `测试假设 (${assumptions.length})`,
      assumptionLines,
      220,
      Math.floor(limit * 0.08),
    ),
  ];

  const fullText = sections.join('\n\n');
  if (fullText.length <= limit) {
    return fullText;
  }
  const suffix = `\n…（报告已截断，完整内容请查看工作台）`;
  return `${fullText.slice(0, Math.max(0, limit - suffix.length))}${suffix}`;
}

function formatPendingInputs(inputsPage) {
  const pending = (
    Array.isArray(inputsPage?.items) ? inputsPage.items : []
  ).filter((item) => item.status === 'pending');
  if (pending.length === 0) {
    return { pending, text: '待回答提问: 无' };
  }
  const lines = [`待回答提问 (${pending.length}):`];
  for (const item of pending) {
    const opts =
      Array.isArray(item.options) && item.options.length > 0
        ? ` | 选项: ${item.options.join(' / ')}`
        : '';
    lines.push(
      `- inputId: ${item.id} | 类型: ${item.kind} | 问题: ${item.prompt}${opts}`,
    );
  }
  return { pending, text: lines.join('\n') };
}

const TOOLS = [
  {
    name: 'start_session',
    description:
      '新建并启动一个 LocalQA 自动化测试会话，返回会话 ID（runId）与工作台网页链接。',
    inputSchema: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          minLength: 1,
          maxLength: 4000,
          description: '本次测试的目标、变更点或要验证的业务流程描述。',
        },
        targetUrl: {
          type: 'string',
          description:
            '被测页面 URL（可选；未传时使用环境变量 LOCALQA_DEFAULT_TARGET_URL）。',
        },
        environmentId: {
          type: 'string',
          description:
            '测试环境 UUID（可选；未传时使用 LOCALQA_ENVIRONMENT_ID；当 allowBusinessOps=true 时必填）。',
        },
        authProfileId: {
          type: 'string',
          description:
            '认证配置 UUID（可选；未传时使用 LOCALQA_AUTH_PROFILE_ID）。',
        },
        maxCases: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: '本次会话最多规划与执行的测试用例数（可选，1–500）。',
        },
        allowBusinessOps: {
          type: 'boolean',
          description:
            '是否允许业务操作（创建、修改、清理测试数据）。不传时：有测试环境且你有项目配置权限就默认允许，否则只读；设为 false 强制只读；设为 true 时必须提供 environmentId。',
        },
      },
      required: ['objective'],
      additionalProperties: false,
    },
    annotations: MUTATING_ANNOTATIONS,
  },
  {
    name: 'get_session',
    description:
      '查询指定测试会话的状态、阶段、标题、执行统计，并列出当前待回答的提问。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: '测试会话 UUID。',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'wait_session',
    description:
      '轮询等待测试会话结束或出现待回答的提问（每 15 秒检查一次，默认最长 300 秒，最大 900 秒）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: '测试会话 UUID。',
        },
        timeoutSeconds: {
          type: 'integer',
          minimum: 1,
          maximum: 900,
          default: 300,
          description: '最长等待秒数（默认 300，最大 900）。',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_report',
    description:
      '获取测试会话报告并整理为精简文本，包含用例结论、问题详情（严重程度、期望、实际、已知/复发、禅道号）、覆盖缺口、测试假设与复测结果（控制在 8000 字以内）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: '测试会话 UUID。',
        },
        maxChars: {
          type: 'integer',
          minimum: 500,
          maximum: 8000,
          default: 8000,
          description: '返回报告最大字符数（默认且最大 8000）。',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'list_findings',
    description:
      '列出项目中的问题列表，支持按审核与处理状态（needs_review、open、fixed、dismissed、all）及条数筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        state: {
          type: 'string',
          enum: FINDING_FILTER_STATES,
          description:
            '问题状态筛选：needs_review（待审核）、open（待处理）、fixed（已修复）、dismissed（已忽略）、all（全部）。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '返回最大条数（1–100）。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_finding',
    description:
      '获取单条问题的完整详情（期望、实际、复现步骤、关联禅道等）及历次复测记录。',
    inputSchema: {
      type: 'object',
      properties: {
        findingId: {
          type: 'string',
          description: '问题 UUID。',
        },
      },
      required: ['findingId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'retest_finding',
    description:
      '针对单条问题发起复测会话（自动沿用原会话的环境与登录认证配置；模型默认沿用原会话，原模型不可用时可用 modelProfileId 换一个），返回新会话 runId 与网页链接。',
    inputSchema: {
      type: 'object',
      properties: {
        findingId: {
          type: 'string',
          description: '要复测的问题 UUID。',
        },
        modelProfileId: {
          type: 'string',
          description:
            '可选：本次复测使用的模型配置 UUID（须已授权给该项目）；不填则沿用原会话的模型。',
        },
      },
      required: ['findingId'],
      additionalProperties: false,
    },
    annotations: MUTATING_ANNOTATIONS,
  },
  {
    name: 'answer_question',
    description:
      '回答测试会话中主 AI 提出的待处理提问（先查询提问当前版本，再按 InputResponse 契约提交答复）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: '测试会话 UUID。',
        },
        inputId: {
          type: 'string',
          description: '待回答提问的 UUID。',
        },
        answer: {
          type: 'string',
          description:
            '回答内容（澄清说明文本、一次性验证码或认证配置 UUID）。',
        },
        decision: {
          type: 'string',
          enum: INPUT_DECISIONS,
          description: '回答决策（默认 provide；如需拒绝可传 reject）。',
        },
      },
      required: ['runId', 'inputId', 'answer'],
      additionalProperties: false,
    },
    annotations: MUTATING_ANNOTATIONS,
  },
  {
    name: 'send_message',
    description:
      '向运行中的测试会话发送补充说明或引导消息（自动附带会话当前 contextVersion）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: '测试会话 UUID。',
        },
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 4000,
          description: '要发送给会话主 AI 的消息内容。',
        },
      },
      required: ['runId', 'text'],
      additionalProperties: false,
    },
    annotations: MUTATING_ANNOTATIONS,
  },
  {
    name: 'cancel_session',
    description: '停止并取消指定的测试会话。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: '测试会话 UUID。',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    annotations: MUTATING_ANNOTATIONS,
  },
];

export function createServer({
  fetch: fetchImpl = globalThis.fetch,
  env = process.env,
  sleep = defaultSleep,
  createTimeoutSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
} = {}) {
  const knownSecrets = new Set();
  const runWriteQueues = new Map();
  const runCancelQueues = new Map();
  if (env.LOCALQA_API_TOKEN?.trim()) {
    knownSecrets.add(env.LOCALQA_API_TOKEN.trim());
  }

  const scrub = (value) => scrubSecrets(value, knownSecrets);

  async function getConfig() {
    const config = await resolveConfig(env);
    knownSecrets.add(config.token);
    return config;
  }

  function waitForQueueTurn(previous, signal, timeoutMs) {
    if (signal.aborted) {
      return Promise.reject(new ApiRequestTimeoutError(timeoutMs));
    }
    return new Promise((resolveTurn, rejectTurn) => {
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        cleanup();
        rejectTurn(new ApiRequestTimeoutError(timeoutMs));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      previous.then(() => {
        cleanup();
        if (signal.aborted) {
          rejectTurn(new ApiRequestTimeoutError(timeoutMs));
        } else {
          resolveTurn();
        }
      });
      if (signal.aborted) onAbort();
    });
  }

  async function withRunWriteLock(queues, runId, operation, signal, timeoutMs) {
    const previous = queues.get(runId) ?? Promise.resolve();
    let release;
    const current = new Promise((resolveCurrent) => {
      release = resolveCurrent;
    });
    const tail = previous.then(() => current);
    queues.set(runId, tail);
    try {
      await waitForQueueTurn(previous, signal, timeoutMs);
      if (signal.aborted) throw new ApiRequestTimeoutError(timeoutMs);
      return await operation();
    } finally {
      release();
      if (queues.get(runId) === tail) {
        queues.delete(runId);
      }
    }
  }

  async function apiRunQueuedWriteRequest(
    queues,
    config,
    runId,
    method,
    path,
    options = {},
  ) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_API_REQUEST_TIMEOUT_MS;
    const signal = createTimeoutSignal(Math.max(1, timeoutMs));
    return withRunWriteLock(
      queues,
      runId,
      () => apiRequest(config, method, path, { ...options, timeoutMs, signal }),
      signal,
      timeoutMs,
    );
  }

  async function apiRunWriteRequest(config, runId, method, path, options) {
    return apiRunQueuedWriteRequest(
      runWriteQueues,
      config,
      runId,
      method,
      path,
      options,
    );
  }

  async function apiRunCancelRequest(config, runId, method, path, options) {
    return apiRunQueuedWriteRequest(
      runCancelQueues,
      config,
      runId,
      method,
      path,
      options,
    );
  }

  async function apiRequest(
    config,
    method,
    path,
    {
      body,
      idempotencyKey,
      timeoutMs = DEFAULT_API_REQUEST_TIMEOUT_MS,
      signal: suppliedSignal,
    } = {},
  ) {
    const url = new URL(path, config.apiBaseUrl);
    const requestTimeoutMs = Math.max(1, timeoutMs);
    const signal = suppliedSignal ?? createTimeoutSignal(requestTimeoutMs);
    if (signal.aborted) throw new ApiRequestTimeoutError(timeoutMs);
    let response;
    let rawText;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${config.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal,
      });
      rawText = await response.text();
    } catch (err) {
      if (signal.aborted) throw new ApiRequestTimeoutError(timeoutMs);
      const detail = scrub(err instanceof Error ? err.message : String(err));
      throw new McpToolError(`请求 LocalQA 接口失败: ${detail}`);
    }

    if (!response.ok) {
      let parsed = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }
      const statusMessage = getHttpErrorStatusMessage(response.status);
      if (
        parsed &&
        typeof parsed === 'object' &&
        (typeof parsed.code === 'string' ||
          typeof parsed.message === 'string' ||
          statusMessage)
      ) {
        const code = typeof parsed.code === 'string' ? parsed.code : '';
        const message =
          typeof parsed.message === 'string' ? parsed.message : '';
        const codePart = code ? `[${code}] ` : '';
        const messagePart =
          message && message !== code ? message : statusMessage;
        throw new McpToolError(
          scrub(`HTTP ${response.status} ${codePart}${messagePart}`.trim()),
        );
      }
      const fallback = rawText.trim()
        ? compactText(rawText, 500)
        : statusMessage || response.statusText || 'API request failed';
      throw new McpToolError(scrub(`HTTP ${response.status}: ${fallback}`));
    }

    if (!rawText) return null;
    try {
      return JSON.parse(rawText);
    } catch {
      throw new McpToolError('LocalQA 接口返回了非 JSON 响应');
    }
  }

  async function callTool(name, rawArgs) {
    const args =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? rawArgs
        : {};
    const config = await getConfig();

    switch (name) {
      case 'start_session': {
        if (
          typeof args.objective !== 'string' ||
          args.objective.trim().length < 1 ||
          args.objective.length > 4000
        ) {
          throw new McpToolError('objective 必须是 1–4000 字的非空字符串');
        }
        const rawTargetUrl = args.targetUrl?.trim() || config.defaultTargetUrl;
        if (!rawTargetUrl) {
          throw new McpToolError(
            '缺少 targetUrl，请在参数中传入或设置 LOCALQA_DEFAULT_TARGET_URL',
          );
        }
        const targetUrl = validateHttpUrl(rawTargetUrl, 'targetUrl');
        const environmentId = args.environmentId?.trim()
          ? assertUuid(args.environmentId, 'environmentId')
          : config.environmentId;
        const authProfileId = args.authProfileId?.trim()
          ? assertUuid(args.authProfileId, 'authProfileId')
          : config.authProfileId;

        if (
          args.maxCases !== undefined &&
          (!Number.isSafeInteger(args.maxCases) ||
            args.maxCases < 1 ||
            args.maxCases > 500)
        ) {
          throw new McpToolError('maxCases 必须是 1–500 的整数');
        }
        if (
          args.allowBusinessOps !== undefined &&
          typeof args.allowBusinessOps !== 'boolean'
        ) {
          throw new McpToolError('allowBusinessOps 必须是布尔值');
        }
        if (args.allowBusinessOps === true && !environmentId) {
          throw new McpToolError(
            '开启 allowBusinessOps=true 时必须提供 environmentId（可通过参数或 LOCALQA_ENVIRONMENT_ID 配置）',
          );
        }

        const body = {
          projectId: config.projectId,
          targetUrl,
          brief: args.objective.trim(),
          taskIntent: 'flow',
          ...(environmentId ? { environmentId } : {}),
          ...(authProfileId ? { authProfileId } : {}),
          ...(args.maxCases !== undefined
            ? { budget: { maxCases: args.maxCases } }
            : {}),
          ...(args.allowBusinessOps === true
            ? { actionPolicy: 'approved_workflows' }
            : args.allowBusinessOps === false
              ? { actionPolicy: 'non_submitting' }
              : {}),
        };

        const run = await apiRequest(config, 'POST', '/api/v1/runs', {
          body,
          idempotencyKey: randomUUID(),
        });
        const webLink = `${config.webUrl}/#/workbench?runId=${run.id}`;
        return [
          '已启动测试会话',
          `runId: ${run.id}`,
          `状态: ${run.status}`,
          `阶段: ${run.phase}`,
          `目标地址: ${run.targetUrl}`,
          `网页链接: ${webLink}`,
        ].join('\n');
      }

      case 'get_session': {
        const runId = assertUuid(args.runId, 'runId');
        const run = await apiRequest(config, 'GET', `/api/v1/runs/${runId}`);
        const inputsPage = await apiRequest(
          config,
          'GET',
          `/api/v1/runs/${runId}/inputs`,
        );
        const stats = run.stats;
        const statsLine = stats
          ? `用例 ${stats.cases} / 通过 ${stats.passed} / 问题用例 ${stats.issues} / 阻塞 ${stats.blocked} / 发现问题 ${stats.findings}`
          : '暂无统计';
        const { text: pendingText } = formatPendingInputs(inputsPage);
        return [
          `runId: ${run.id}`,
          `标题: ${run.title ?? '（未命名会话）'}`,
          `状态: ${run.status}`,
          `阶段: ${run.phase}`,
          `完成度: ${run.completion}（结束原因: ${run.terminationReason ?? '无'}）`,
          `统计: ${statsLine}`,
          `网页链接: ${config.webUrl}/#/workbench?runId=${run.id}`,
          pendingText,
        ].join('\n');
      }

      case 'wait_session': {
        const runId = assertUuid(args.runId, 'runId');
        const timeoutSeconds =
          args.timeoutSeconds === undefined ? 300 : args.timeoutSeconds;
        if (
          !Number.isSafeInteger(timeoutSeconds) ||
          timeoutSeconds < 1 ||
          timeoutSeconds > 900
        ) {
          throw new McpToolError('timeoutSeconds 必须是 1–900 的整数');
        }
        const budgetMs = timeoutSeconds * 1000;
        const startedAt = Date.now();
        let virtualElapsedMs = 0;

        const elapsedMs = () =>
          Math.max(virtualElapsedMs, Date.now() - startedAt);
        const timeoutResult = (run) =>
          [
            `停止原因: 等待超时（已等待 ${timeoutSeconds} 秒，会话仍在进行中）`,
            `runId: ${run?.id ?? runId}`,
            ...(run ? [`当前状态: ${run.status}（阶段: ${run.phase}）`] : []),
            `网页链接: ${config.webUrl}/#/workbench?runId=${runId}`,
          ].join('\n');

        while (true) {
          const runTimeoutMs = budgetMs - elapsedMs();
          if (runTimeoutMs <= 0) return timeoutResult();

          let run;
          try {
            run = await apiRequest(config, 'GET', `/api/v1/runs/${runId}`, {
              timeoutMs: runTimeoutMs,
            });
          } catch (error) {
            if (error instanceof ApiRequestTimeoutError) return timeoutResult();
            throw error;
          }
          if (TERMINAL_RUN_STATUSES.has(run.status)) {
            const stats = run.stats;
            const statsLine = stats
              ? `用例 ${stats.cases} / 通过 ${stats.passed} / 问题用例 ${stats.issues} / 阻塞 ${stats.blocked} / 发现问题 ${stats.findings}`
              : '暂无统计';
            return [
              `停止原因: 会话已结束 (${run.status})`,
              `runId: ${run.id}`,
              `标题: ${run.title ?? '（未命名会话）'}`,
              `结束原因: ${run.terminationReason ?? '无'}`,
              `统计: ${statsLine}`,
              `网页链接: ${config.webUrl}/#/workbench?runId=${run.id}`,
            ].join('\n');
          }

          const inputsTimeoutMs = budgetMs - elapsedMs();
          let inputsPage = { items: [] };
          if (inputsTimeoutMs > 0) {
            try {
              inputsPage = await apiRequest(
                config,
                'GET',
                `/api/v1/runs/${runId}/inputs`,
                { timeoutMs: inputsTimeoutMs },
              );
            } catch (error) {
              if (error instanceof ApiRequestTimeoutError)
                return timeoutResult(run);
              throw error;
            }
          }
          const { pending, text: pendingText } =
            formatPendingInputs(inputsPage);

          if (pending.length > 0) {
            return [
              '停止原因: 出现待回答的提问',
              `runId: ${run.id}`,
              `当前状态: ${run.status}（阶段: ${run.phase}）`,
              pendingText,
              `网页链接: ${config.webUrl}/#/workbench?runId=${run.id}`,
            ].join('\n');
          }

          const currentElapsedMs = elapsedMs();
          if (currentElapsedMs >= budgetMs) {
            return timeoutResult(run);
          }

          const waitMs = Math.min(
            POLL_INTERVAL_MS,
            budgetMs - currentElapsedMs,
          );
          await sleep(waitMs);
          virtualElapsedMs += waitMs;
        }
      }

      case 'get_report': {
        const runId = assertUuid(args.runId, 'runId');
        if (
          args.maxChars !== undefined &&
          (!Number.isSafeInteger(args.maxChars) ||
            args.maxChars < 500 ||
            args.maxChars > REPORT_DEFAULT_MAX_CHARS)
        ) {
          throw new McpToolError('maxChars 必须是 500–8000 的整数');
        }
        const report = await apiRequest(
          config,
          'GET',
          `/api/v1/runs/${runId}/report`,
        );
        return formatReport(report, runId, config.webUrl, args.maxChars);
      }

      case 'list_findings': {
        if (
          args.state !== undefined &&
          (typeof args.state !== 'string' || !FINDING_STATE_SET.has(args.state))
        ) {
          throw new McpToolError(
            `state 必须是 ${FINDING_FILTER_STATES.join(' / ')} 之一`,
          );
        }
        if (
          args.limit !== undefined &&
          (!Number.isSafeInteger(args.limit) ||
            args.limit < 1 ||
            args.limit > 100)
        ) {
          throw new McpToolError('limit 必须是 1–100 的整数');
        }
        const params = new URLSearchParams();
        if (args.state !== undefined) params.set('state', args.state);
        if (args.limit !== undefined) params.set('limit', String(args.limit));
        const qs = params.toString();
        const page = await apiRequest(
          config,
          'GET',
          `/api/v1/projects/${config.projectId}/findings${qs ? `?${qs}` : ''}`,
        );
        const counts = page?.counts ?? {};
        const items = Array.isArray(page?.items) ? page.items : [];
        const lines = [
          `问题统计: 待审核 ${counts.needs_review ?? 0} / 待处理 ${counts.open ?? 0} / 已修复 ${counts.fixed ?? 0} / 已忽略 ${counts.dismissed ?? 0}`,
          `本次返回 (${items.length} 条):`,
        ];
        if (items.length === 0) {
          lines.push('无');
        } else {
          for (const row of items) {
            const f = row.finding ?? {};
            const zentao = f.externalIssue?.id
              ? ` | 禅道 #${f.externalIssue.id}`
              : '';
            lines.push(
              `- [${row.reviewState}] [${f.severity}] ${f.title} (findingId: ${f.id} | 出现 ${row.occurrences} 次 | 最近会话: ${row.lastSeenRunId}${zentao})`,
            );
          }
        }
        return lines.join('\n');
      }

      case 'get_finding': {
        const findingId = assertUuid(args.findingId, 'findingId');
        const finding = await apiRequest(
          config,
          'GET',
          `/api/v1/findings/${findingId}`,
        );
        const retestsPage = await apiRequest(
          config,
          'GET',
          `/api/v1/findings/${findingId}/retests`,
        );
        const steps = Array.isArray(finding.reproSteps)
          ? finding.reproSteps
          : [];
        const retests = Array.isArray(retestsPage?.items)
          ? retestsPage.items
          : [];

        const lines = [
          `# 问题详情：${finding.title}`,
          `- findingId: ${finding.id}`,
          `- 所属会话: ${finding.runId}`,
          `- 严重程度: ${finding.severity} | 类型: ${finding.kind} | 验证状态: ${finding.status}`,
          `- 审核判定: ${finding.triageDisposition}`,
          `- 来源/复发: ${describeFindingOrigin(finding)}`,
          `- 关联禅道: ${describeZentaoIssue(finding.externalIssue)}${finding.externalIssue?.url ? ` (${finding.externalIssue.url})` : ''}`,
          `- 期望 (${finding.expectedSource}): ${finding.expected}`,
          `- 实际: ${finding.actual}`,
          '## 复现步骤',
          steps.length > 0
            ? steps.map((s, idx) => `${idx + 1}. ${s}`).join('\n')
            : '无',
          `## 复测记录 (${retests.length})`,
          retests.length > 0
            ? retests
                .map((r) => {
                  const label = RETEST_OUTCOME_LABELS[r.outcome] ?? r.outcome;
                  const recur = r.recurrenceFindingId
                    ? ` | 本次复发问题: ${r.recurrenceFindingId}`
                    : '';
                  return `- ${r.createdAt} | ${label} | 会话: ${r.runTitle ?? r.runId} (${r.runId}, ${r.runStatus})${recur}`;
                })
                .join('\n')
            : '无',
        ];
        return lines.join('\n');
      }

      case 'retest_finding': {
        const findingId = assertUuid(args.findingId, 'findingId');
        const modelProfileId =
          args.modelProfileId === undefined
            ? undefined
            : assertUuid(args.modelProfileId, 'modelProfileId');
        const run = await apiRequest(
          config,
          'POST',
          `/api/v1/findings/${findingId}/retest`,
          modelProfileId ? { body: { modelProfileId } } : {},
        );
        const webLink = `${config.webUrl}/#/workbench?runId=${run.id}`;
        return [
          '已开始单条问题复测',
          `findingId: ${findingId}`,
          `runId: ${run.id}`,
          `状态: ${run.status}`,
          `网页链接: ${webLink}`,
        ].join('\n');
      }

      case 'answer_question': {
        const runId = assertUuid(args.runId, 'runId');
        const inputId = assertUuid(args.inputId, 'inputId');
        if (typeof args.answer !== 'string') {
          throw new McpToolError('answer 必须是字符串');
        }
        const decision = args.decision ?? 'provide';
        if (typeof decision !== 'string' || !INPUT_DECISION_SET.has(decision)) {
          throw new McpToolError(
            `decision 必须是 ${INPUT_DECISIONS.join(' / ')} 之一`,
          );
        }
        if (decision !== 'reject' && args.answer.trim().length < 1) {
          throw new McpToolError('answer 不能为空');
        }

        const inputsPage = await apiRequest(
          config,
          'GET',
          `/api/v1/runs/${runId}/inputs`,
        );
        const items = Array.isArray(inputsPage?.items) ? inputsPage.items : [];
        const target = items.find((item) => item.id === inputId);
        if (!target) {
          throw new McpToolError(`未找到对应的提问: ${inputId}`);
        }

        let body;
        if (decision === 'reject') {
          body = { expectedVersion: target.version, decision: 'reject' };
        } else if (target.kind === 'one_time_code') {
          body = {
            expectedVersion: target.version,
            decision: 'provide',
            oneTimeCode: args.answer.trim(),
          };
        } else if (target.kind === 'auth_profile') {
          body = {
            expectedVersion: target.version,
            decision: 'provide',
            authProfileId: assertUuid(args.answer, 'authProfileId'),
          };
        } else {
          body = {
            expectedVersion: target.version,
            decision,
            text: args.answer,
          };
        }

        const updated = await apiRunWriteRequest(
          config,
          runId,
          'POST',
          `/api/v1/runs/${runId}/inputs/${inputId}/respond`,
          { body },
        );
        return [
          '已提交提问回答',
          `runId: ${runId}`,
          `inputId: ${updated.id ?? inputId}`,
          `状态: ${updated.status}`,
          `版本: ${updated.version}`,
        ].join('\n');
      }

      case 'send_message': {
        const runId = assertUuid(args.runId, 'runId');
        if (
          typeof args.text !== 'string' ||
          args.text.trim().length < 1 ||
          args.text.length > 4000
        ) {
          throw new McpToolError('text 必须是 1–4000 字的非空字符串');
        }
        const run = await apiRequest(config, 'GET', `/api/v1/runs/${runId}`);
        const updated = await apiRunWriteRequest(
          config,
          runId,
          'POST',
          `/api/v1/runs/${runId}/messages`,
          {
            body: {
              text: args.text.trim(),
              expectedContextVersion: run.contextVersion,
            },
          },
        );
        return [
          '已发送会话消息',
          `runId: ${updated.id ?? runId}`,
          `状态: ${updated.status}`,
          `contextVersion: ${updated.contextVersion}`,
        ].join('\n');
      }

      case 'cancel_session': {
        const runId = assertUuid(args.runId, 'runId');
        const run = await apiRunCancelRequest(
          config,
          runId,
          'POST',
          `/api/v1/runs/${runId}/cancel`,
        );
        return [
          '已请求停止测试会话',
          `runId: ${run.id ?? runId}`,
          `状态: ${run.status}`,
          `结束原因: ${run.terminationReason ?? '无'}`,
        ].join('\n');
      }

      default:
        return null;
    }
  }

  async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId =
      Object.prototype.hasOwnProperty.call(message, 'id') &&
      message.id !== undefined;
    const id = hasId ? message.id : null;

    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    if (!hasId) {
      // Notifications (e.g. notifications/initialized, notifications/cancelled) never emit a response frame.
      return null;
    }

    switch (message.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };

      case 'ping':
        return {
          jsonrpc: '2.0',
          id,
          result: {},
        };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: TOOLS,
          },
        };

      case 'tools/call': {
        const toolName = message.params?.name;
        if (
          typeof toolName !== 'string' ||
          !TOOLS.some((t) => t.name === toolName)
        ) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: scrub(`Unknown tool: ${String(toolName ?? '')}`),
            },
          };
        }
        try {
          const text = await callTool(toolName, message.params?.arguments);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: scrub(text) }],
            },
          };
        } catch (err) {
          const errorMessage = scrub(
            err instanceof Error ? err.message : String(err),
          );
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: errorMessage }],
            },
          };
        }
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: scrub(`Method not found: ${message.method}`),
          },
        };
    }
  }

  return { handle, scrub };
}

export function runStdioServer(
  server,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  let buffer = '';
  const inFlight = new Set();

  const processLine = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })}\n`,
      );
      return;
    }
    try {
      const response = await server.handle(parsed);
      if (response !== null && response !== undefined) {
        stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (err) {
      const safeDetail = server.scrub(
        err instanceof Error ? err.message : String(err),
      );
      stderr.write(`[localqa-mcp] Internal error: ${safeDetail}\n`);
      if (
        parsed &&
        typeof parsed === 'object' &&
        Object.prototype.hasOwnProperty.call(parsed, 'id') &&
        parsed.id !== undefined
      ) {
        stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: 'Internal error' },
          })}\n`,
        );
      }
    }
  };

  const trackLine = (line) => {
    const task = processLine(line);
    inFlight.add(task);
    task.then(
      () => inFlight.delete(task),
      () => inFlight.delete(task),
    );
  };

  stdin.setEncoding('utf8');
  stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      trackLine(line);
    }
  });

  return new Promise((resolveDone, rejectDone) => {
    stdin.on('error', (err) => {
      stderr.write(`[localqa-mcp] stdin error: ${server.scrub(err.message)}\n`);
      rejectDone(err);
    });
    stdin.on('end', () => {
      if (buffer.trim()) {
        const remaining = buffer;
        buffer = '';
        trackLine(remaining);
      }
      Promise.all([...inFlight]).then(resolveDone, rejectDone);
    });
  });
}

const isMain =
  process.argv[1]?.endsWith('localqa-mcp.mjs') ||
  (Boolean(process.argv[1]) &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url));

if (isMain) {
  const server = createServer();
  runStdioServer(server).catch(() => {
    console.error('[localqa-mcp] MCP stdio loop terminated unexpectedly');
    process.exitCode = 1;
  });
}
