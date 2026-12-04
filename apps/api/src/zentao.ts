/**
 * ZenTao (禅道) REST/web client and the bug draft a finding turns into.
 *
 * Bugs are created through the REST API (token from /api.php/v1/tokens).
 * ZenTao 22.x cannot attach files through REST, so screenshots go through the
 * web upload route (file/ajaxUpload, PATH_INFO or GET style) with a logged-in web
 * session and a same-origin Referer (the framework CSRF filter empties
 * $_FILES otherwise). The password never leaves this module except in the
 * login requests themselves.
 */
import type {
  CaseDefinition,
  Finding,
  ZentaoBugDraft,
  ZentaoSettings,
} from '@localqa/contracts';

export class ZentaoError extends Error {
  constructor(
    /** auth: bad account/password; network: unreachable; rejected: ZenTao refused. */
    readonly kind: 'auth' | 'network' | 'rejected' | 'not_found',
    message: string,
    /** The request may have reached ZenTao even though no answer came back. */
    readonly maybeSent = false,
  ) {
    super(message);
    this.name = 'ZentaoError';
  }
}

/** Connection failures that prove the request never left. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

export interface ZentaoCredentials {
  baseUrl: string;
  account: string;
  password: string;
}

const TIMEOUT_MS = 15000;
/** ZenTao 22.x answers some refusals with HTTP 200 and one of these. */
const FAILED = new Set(['fail', 'failed', 'error']);
export const normalizeBaseUrl = (url: string): string =>
  url.replace(/\/+$/, '');
export const bugUrl = (baseUrl: string, id: string | number): string =>
  `${normalizeBaseUrl(baseUrl)}/bug-view-${id}.html`;

/** A ZenTao status may be a code string or {code,name}. */
function code(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  if (value && typeof value === 'object') {
    const inner = (value as { code?: unknown }).code;
    if (typeof inner === 'string') return inner || null;
  }
  return null;
}

export class ZentaoClient {
  readonly #base: string;
  readonly #account: string;
  readonly #password: string;
  readonly #fetch: typeof fetch;
  #token: string | null = null;
  #mode: 'PATH_INFO' | 'GET' | null = null;

  constructor(credentials: ZentaoCredentials, transport: typeof fetch = fetch) {
    this.#base = normalizeBaseUrl(credentials.baseUrl);
    this.#account = credentials.account;
    this.#password = credentials.password;
    this.#fetch = transport;
  }

  async #send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.#fetch(this.#base + path, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } })?.cause?.code;
      throw new ZentaoError(
        'network',
        '连不上禅道服务，请检查地址和网络。',
        !(typeof code === 'string' && NOT_SENT.has(code)),
      );
    }
  }

  async #json(path: string, init: RequestInit = {}): Promise<unknown> {
    const token = await this.token();
    const response = await this.#send(path, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        Token: token,
      },
    });
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (response.status === 401)
      throw new ZentaoError('auth', '禅道登录已失效或账号无权限。');
    const failed =
      !!data &&
      typeof data === 'object' &&
      FAILED.has(String((data as { status?: unknown }).status));
    if (response.status === 404)
      throw new ZentaoError('not_found', '禅道里找不到这个对象。');
    if (!response.ok || data === null || failed)
      throw new ZentaoError(
        'rejected',
        `禅道拒绝了请求（HTTP ${response.status}）${zentaoMessage(data)}`,
      );
    return data;
  }

  /** API v2 login (what the official CLI uses on 22.x), v1 tokens as fallback. */
  async token(): Promise<string> {
    if (this.#token) return this.#token;
    // Fall back to v1 only when v2 is missing: a second wrong-password try
    // would bring a ZenTao account lockout closer.
    for (const path of ['/api.php/v2/users/login', '/api.php/v1/tokens']) {
      const response = await this.#send(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          account: this.#account,
          password: this.#password,
        }),
      });
      if (response.status === 404) continue;
      const data = (await response.json().catch(() => null)) as {
        token?: unknown;
        status?: unknown;
      } | null;
      if (
        response.ok &&
        typeof data?.token === 'string' &&
        data.token &&
        !FAILED.has(String(data.status))
      ) {
        this.#token = data.token;
        return this.#token;
      }
      break;
    }
    throw new ZentaoError('auth', '禅道账号或密码不对。');
  }

  async product(productId: number): Promise<{ id: number; name: string }> {
    const raw = (await this.#json(`/api.php/v2/products/${productId}`)) as {
      product?: { name?: unknown };
      name?: unknown;
    };
    const data = raw.product ?? raw;
    if (typeof data.name !== 'string')
      throw new ZentaoError('not_found', `禅道里找不到产品 ${productId}。`);
    return { id: productId, name: data.name };
  }

  async createBug(
    productId: number,
    draft: ZentaoBugDraft,
  ): Promise<{ id: string }> {
    const body: Record<string, unknown> = {
      productID: productId,
      title: draft.title,
      severity: draft.severity,
      pri: draft.pri,
      type: draft.type,
      openedBuild: [draft.openedBuild],
      steps: stepsHtml(draft.steps),
    };
    if (draft.assignedTo) body['assignedTo'] = draft.assignedTo;
    if (draft.moduleId) body['module'] = draft.moduleId;
    const raw = (await this.#json('/api.php/v2/bugs', {
      method: 'POST',
      body: JSON.stringify(body),
    })) as { id?: unknown; data?: { id?: unknown }; bug?: { id?: unknown } };
    const value = raw.id ?? raw.data?.id ?? raw.bug?.id;
    const id =
      typeof value === 'number' || typeof value === 'string'
        ? String(value)
        : '';
    const data = raw;
    if (!/^[1-9][0-9]{0,15}$/.test(id))
      throw new ZentaoError(
        'rejected',
        `禅道没有返回 Bug 编号${zentaoMessage(data)}`,
      );
    return { id };
  }

  async bug(id: string): Promise<{
    status: string | null;
    resolution: string | null;
    assignedTo: string | null;
    module: number | null;
  }> {
    const raw = (await this.#json(
      `/api.php/v2/bugs/${encodeURIComponent(id)}`,
    )) as {
      bug?: Record<string, unknown>;
    } & Record<string, unknown>;
    const data = raw.bug ?? raw;
    const assigned = data['assignedTo'];
    const module = Number(
      data['module'] && typeof data['module'] === 'object'
        ? (data['module'] as { id?: unknown }).id
        : data['module'],
    );
    return {
      status: code(data['status']),
      resolution: code(data['resolution']),
      assignedTo:
        typeof assigned === 'string'
          ? assigned || null
          : assigned && typeof assigned === 'object'
            ? String((assigned as { account?: unknown }).account ?? '') || null
            : null,
      module: Number.isFinite(module) && module > 0 ? module : null,
    };
  }

  /**
   * ZenTao serves its web pages either as /module-method-args.html
   * (PATH_INFO) or as /index.php?m=module&f=method&arg=… (GET); each mode
   * ignores the other's URLs. An anonymous request for the root redirects to
   * the login page in the server's own style.
   */
  async #requestMode(): Promise<'PATH_INFO' | 'GET'> {
    if (this.#mode) return this.#mode;
    try {
      const response = await this.#send('/', { method: 'GET' });
      const location = response.headers.get('location') ?? '';
      const body = location ? '' : await response.text().catch(() => '');
      this.#mode =
        /[?&]m=user/.test(location) || /"requestType":"GET"/.test(body)
          ? 'GET'
          : 'PATH_INFO';
    } catch {
      this.#mode = 'PATH_INFO';
    }
    return this.#mode;
  }

  async #page(
    module: string,
    method: string,
    params: Array<[string, string]> = [],
    view: 'html' | 'json' = 'html',
  ): Promise<string> {
    return (await this.#requestMode()) === 'GET'
      ? `/index.php?m=${module}&f=${method}${params
          .map(([key, value]) => `&${key}=${encodeURIComponent(value)}`)
          .join('')}${view === 'json' ? '&t=json' : ''}`
      : `/${module}-${method}${params
          .map(([, value]) => `-${value}`)
          .join('')}.${view}`;
  }

  /** The bug's page in this ZenTao's own URL style. */
  async viewUrl(bugId: string): Promise<string> {
    return this.#base + (await this.#page('bug', 'view', [['bugID', bugId]]));
  }

  /** A logged-in web session's cookie header, for the attachment upload. */
  async #webSession(): Promise<string> {
    const jar = new Map<string, string>();
    const keep = (response: Response) => {
      for (const line of response.headers.getSetCookie?.() ?? []) {
        const pair = line.split(';', 1)[0] ?? '';
        const at = pair.indexOf('=');
        if (at > 0)
          jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
    };
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const loginPage = await this.#page('user', 'login');
    keep(await this.#send(loginPage, { method: 'GET' }));
    const path = new URL(this.#base + '/').pathname;
    const login = await this.#send(
      await this.#page('user', 'login', [], 'json'),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          Referer: this.#base + loginPage,
          Cookie: cookie(),
        },
        body: new URLSearchParams({
          account: this.#account,
          password: this.#password,
          referer: path,
        }).toString(),
      },
    );
    keep(login);
    const payload = (await login.json().catch(() => null)) as {
      status?: unknown;
    } | null;
    if (payload?.status !== 'success')
      throw new ZentaoError('auth', '禅道网页登录失败，附件没有上传。');
    return cookie();
  }

  /** Uploads files to an existing bug; returns one error line per failure. */
  async attach(
    bugId: string,
    files: Array<{ name: string; mediaType: string; bytes: Buffer }>,
  ): Promise<string[]> {
    if (!files.length) return [];
    let cookie: string;
    try {
      cookie = await this.#webSession();
    } catch (error) {
      return [error instanceof Error ? error.message : '禅道网页登录失败。'];
    }
    const errors: string[] = [];
    for (const file of files) {
      const form = new FormData();
      form.append(
        'imgFile',
        new Blob([new Uint8Array(file.bytes)], { type: file.mediaType }),
        file.name,
      );
      try {
        const response = await this.#send(
          await this.#page('file', 'ajaxUpload', [
            ['uid', '0'],
            ['objectType', 'bug'],
            ['objectID', bugId],
          ]),
          {
            method: 'POST',
            headers: { Referer: await this.viewUrl(bugId), Cookie: cookie },
            body: form,
          },
        );
        const text = await response.text();
        let data: { result?: unknown; status?: unknown } | null = null;
        try {
          data = JSON.parse(text) as { result?: unknown; status?: unknown };
        } catch {
          data = null;
        }
        if (
          !response.ok ||
          !data ||
          FAILED.has(String(data.result)) ||
          FAILED.has(String(data.status))
        )
          errors.push(`${file.name} 上传失败（HTTP ${response.status}）`);
      } catch (error) {
        errors.push(
          `${file.name} 上传失败：${error instanceof Error ? error.message : '网络错误'}`,
        );
      }
    }
    return errors.slice(0, 10);
  }
}

function zentaoMessage(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const value =
    (data as { message?: unknown }).message ??
    (data as { reason?: unknown }).reason ??
    (data as { error?: unknown }).error;
  const text =
    typeof value === 'string'
      ? value
      : value && typeof value === 'object'
        ? JSON.stringify(value)
        : '';
  return text ? `：${text.slice(0, 200)}` : '';
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Plain text, one paragraph per line, as ZenTao's rich-text steps. */
export function stepsHtml(steps: string): string {
  return steps
    .split(/\r?\n/)
    .map((line) =>
      line.trim() ? `<p>${escapeHtml(line)}</p>` : '<p><br /></p>',
    )
    .join('');
}

/** Local filesystem paths never go into a bug (the reader cannot open them). */
export function stripLocalPaths(text: string): string {
  return text
    .replace(
      /(?<![\w.:/\-])(?:\/Users|\/home|\/private|\/tmp|\/var\/folders|\/data|\/root)\/[^\s，。；、)）"'`]+/g,
      '[本地路径已省略]',
    )
    .replace(/(?<![\w])[A-Za-z]:\\[^\s，。；、)）"'`]+/g, '[本地路径已省略]');
}

const SEVERITY: Record<Finding['severity'], number> = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
  info: 4,
};

/**
 * Who should act on a finding. A documented expectation (the user's spec, an
 * approved project rule) or a plain defect (crash, error page) goes to the
 * developer; an expectation only the test inferred, or a saved case's, goes to
 * the product owner to confirm what the requirement is.
 */
export function routeFinding(finding: Finding): {
  routing: 'developer' | 'product';
  reason: string;
} {
  switch (finding.expectedSource) {
    case 'user_spec':
      return {
        routing: 'developer',
        reason: '期望来自需求说明，属于实现与需求不符，提给开发。',
      };
    case 'project_knowledge':
      return {
        routing: 'developer',
        reason: '期望来自已批准的项目规则，提给开发。',
      };
    case 'generic_smoke':
      return {
        routing: 'developer',
        reason: '页面报错、崩溃或基本功能不可用，不依赖需求条款，提给开发。',
      };
    case 'saved_case':
      return {
        routing: 'product',
        reason: '期望只来自用例，需求文档没有明确条款，先转产品确认。',
      };
    default:
      return {
        routing: 'product',
        reason: '期望是测试按常理推断的，需求文档没有明确条款，先转产品确认。',
      };
  }
}

/** 2026-12-04 15:30 in Beijing time, as testers read it. */
export function beijingTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${parts['year']}-${parts['month']}-${parts['day']} ${parts['hour']}:${parts['minute']}`;
}

const clip = (value: string, max: number) =>
  value.length > max ? value.slice(0, max - 1) + '…' : value;

/** The bug a finding becomes, before the user edits and confirms it. */
export function buildBugDraft(input: {
  finding: Finding;
  cases: CaseDefinition[];
  settings: ZentaoSettings;
  attachmentIds: string[];
  /** Where and when it was found, for the developer reading the bug. */
  environment?: {
    targetUrl: string;
    signIn: string | null;
    testedAt: string;
    sessionLink: string | null;
  };
}): {
  draft: ZentaoBugDraft;
  routing: 'developer' | 'product';
  routingReason: string;
} {
  const { finding, settings } = input;
  const route = routeFinding(finding);
  const clean = (value: string) => stripLocalPaths(value).trim();
  const preconditions = [
    ...new Set(
      input.cases
        .flatMap((c) => c.preconditions)
        .map(clean)
        .filter(Boolean),
    ),
  ].slice(0, 5);
  const steps = finding.reproSteps
    .map((step) =>
      clean(step.startsWith('Navigate ') ? `打开 ${step.slice(9)}` : step),
    )
    .filter(Boolean)
    .slice(0, 20);
  const basis = input.cases
    .flatMap((c) => c.criteria)
    .filter((k) => k.sourceKind === finding.expectedSource)
    .map((k) => clean(k.description))
    .filter(Boolean)
    .slice(0, 3);
  const numbered = (items: string[]) =>
    items.map((item, i) => `${i + 1}. ${item}`);
  const lines =
    route.routing === 'developer'
      ? [
          ...(preconditions.length ? ['【前置条件】', ...preconditions] : []),
          '【步骤】',
          ...(steps.length ? numbered(steps) : ['（见附件截图）']),
          '【实际结果】',
          clean(finding.actual),
          '【期望结果】',
          clean(finding.expected),
          ...(basis.length ? ['【依据】', ...basis] : []),
        ]
      : [
          '【现状】',
          clean(finding.actual),
          '【需求怎么写】',
          `需求文档没有明确条款；测试按${finding.expectedSource === 'saved_case' ? '用例' : '常理'}期望：${clean(finding.expected)}`,
          '【复现步骤】',
          ...(steps.length ? numbered(steps) : ['（见附件截图）']),
          '【请确认】',
          '以上表现能否接受？如需修改，请明确需求。',
        ];
  const env = input.environment;
  if (env)
    lines.push(
      '【环境】',
      `测试地址：${stripLocalPaths(env.targetUrl)}`,
      ...(env.signIn ? [`登录账号配置：${env.signIn}`] : []),
      `测试时间：${beijingTime(env.testedAt)}`,
      '浏览器：Chromium（LocalQA 自动化执行）',
      ...(env.sessionLink ? [`LocalQA 会话：${env.sessionLink}`] : []),
    );
  const severity = SEVERITY[finding.severity];
  return {
    routing: route.routing,
    routingReason: route.reason,
    draft: {
      title: clip(clean(finding.title) || '未命名问题', 255),
      steps: clip(lines.join('\n'), 20000),
      severity,
      pri: severity,
      type: route.routing === 'developer' ? 'codeerror' : 'designdefect',
      assignedTo:
        (route.routing === 'developer'
          ? settings.developerAccount
          : settings.productOwnerAccount) ?? null,
      openedBuild: settings.openedBuild || 'trunk',
      moduleId: settings.moduleId ?? null,
      attachmentIds: input.attachmentIds.slice(0, 10),
    },
  };
}

/** Image type by magic bytes; null for anything ZenTao should not receive. */
export function imageType(
  bytes: Buffer,
): { mediaType: string; ext: string } | null {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return { mediaType: 'image/png', ext: 'png' };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return { mediaType: 'image/jpeg', ext: 'jpg' };
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return { mediaType: 'image/webp', ext: 'webp' };
  return null;
}
