// ZenTao client and bug drafts, against a local fake ZenTao.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  beijingTime,
  ZentaoClient,
  ZentaoError,
  buildBugDraft,
  imageType,
  routeFinding,
  stepsHtml,
  stripLocalPaths,
} from '../dist/zentao.js';

const finding = (patch = {}) => ({
  id: randomUUID(),
  runId: randomUUID(),
  caseIds: [],
  kind: 'functional',
  status: 'confirmed',
  title: '保存后列表没有刷新',
  severity: 'high',
  expected: '保存后列表显示新记录',
  actual: '列表仍是旧数据，截图见 /Users/someone/tmp/a.png',
  expectedSource: 'user_spec',
  reproSteps: ['打开规则列表', '新建一条规则并保存'],
  evidenceRefs: [],
  reproductionRef: null,
  triageDisposition: 'open',
  version: 1,
  ...patch,
});
const settings = {
  projectId: randomUUID(),
  enabled: true,
  baseUrl: 'http://zentao.test/zentao',
  account: 'qa',
  hasPassword: true,
  productId: 7,
  moduleId: null,
  openedBuild: 'trunk',
  developerAccount: 'dev1',
  productOwnerAccount: 'pm1',
  version: 1,
};

test('routing follows where the expectation came from', () => {
  assert.equal(
    routeFinding(finding({ expectedSource: 'user_spec' })).routing,
    'developer',
  );
  assert.equal(
    routeFinding(finding({ expectedSource: 'project_knowledge' })).routing,
    'developer',
  );
  assert.equal(
    routeFinding(finding({ expectedSource: 'generic_smoke' })).routing,
    'developer',
  );
  assert.equal(
    routeFinding(finding({ expectedSource: 'saved_case' })).routing,
    'product',
  );
  assert.equal(
    routeFinding(finding({ expectedSource: 'inferred' })).routing,
    'product',
  );
});

test('developer draft has steps, actual, expected and no local paths', () => {
  const built = buildBugDraft({
    finding: finding(),
    cases: [],
    settings,
    attachmentIds: [],
  });
  assert.equal(built.routing, 'developer');
  assert.equal(built.draft.assignedTo, 'dev1');
  assert.equal(built.draft.severity, 2);
  assert.equal(built.draft.type, 'codeerror');
  assert.match(
    built.draft.steps,
    /【步骤】\n1\. 打开规则列表\n2\. 新建一条规则并保存/,
  );
  assert.match(built.draft.steps, /【实际结果】/);
  assert.match(built.draft.steps, /【期望结果】\n保存后列表显示新记录/);
  assert.doesNotMatch(built.draft.steps, /\/Users\//);
});

test('a draft carries where and when it was found', () => {
  const built = buildBugDraft({
    finding: finding(),
    cases: [],
    settings,
    attachmentIds: [],
    environment: {
      targetUrl: 'http://192.168.111.114:38445/#/rules',
      signIn: '研判平台 admin',
      testedAt: '2026-12-04T07:30:00.000Z',
      sessionLink: 'http://192.168.111.66:8390/#/workbench?runId=r1',
    },
  });
  assert.match(
    built.draft.steps,
    /【环境】\n测试地址：http:\/\/192\.168\.111\.114:38445\/#\/rules\n登录账号配置：研判平台 admin\n测试时间：2026-12-04 15:30\n浏览器：Chromium/,
  );
  assert.match(
    built.draft.steps,
    /LocalQA 会话：http:\/\/192\.168\.111\.66:8390\/#\/workbench\?runId=r1$/,
  );
  assert.equal(beijingTime('2026-12-31T16:05:00Z'), '2027-01-01 00:05');
});

test('product draft asks the product owner to confirm the requirement', () => {
  const built = buildBugDraft({
    finding: finding({ expectedSource: 'inferred', severity: 'info' }),
    cases: [],
    settings,
    attachmentIds: [],
  });
  assert.equal(built.routing, 'product');
  assert.equal(built.draft.assignedTo, 'pm1');
  assert.equal(built.draft.type, 'designdefect');
  assert.equal(built.draft.severity, 4);
  assert.match(
    built.draft.steps,
    /【现状】[\s\S]*【需求怎么写】[\s\S]*【请确认】/,
  );
});

test('steps become escaped paragraphs; local paths are stripped', () => {
  assert.equal(stepsHtml('a<b\n\nc'), '<p>a&lt;b</p><p><br /></p><p>c</p>');
  assert.equal(
    stripLocalPaths('见 /private/tmp/x/y.png 和 C:\\Users\\a.txt'),
    '见 [本地路径已省略] 和 [本地路径已省略]',
  );
  assert.equal(
    stripLocalPaths('http://192.168.1.2/Users/list'),
    'http://192.168.1.2/Users/list',
  );
});

test('image type comes from magic bytes', () => {
  assert.equal(imageType(Buffer.from('89504e470d0a1a0a00', 'hex'))?.ext, 'png');
  assert.equal(imageType(Buffer.from('ffd8ffe000', 'hex'))?.ext, 'jpg');
  assert.equal(imageType(Buffer.from('not an image')), null);
});

/** An in-process fake ZenTao behind the client's injectable fetch. */
function fakeZentao(handler) {
  const seen = [];
  const base = 'http://zentao.test/zentao';
  const transport = async (url, init = {}) => {
    const body =
      init.body === undefined ? '' : await new Response(init.body).text();
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const request = {
      method: init.method ?? 'GET',
      url: String(url).replace('http://zentao.test', ''),
      headers,
      body,
    };
    seen.push(request);
    const reply = handler(request);
    if (reply === 'offline') throw new TypeError('fetch failed');
    const {
      status = 404,
      body: payload = {},
      headers: extra = {},
    } = reply ?? {};
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json', ...extra },
    });
  };
  return { base, seen, transport };
}

test('creates a bug with a token, uploads screenshots through a web session, reads status', async () => {
  const fake = fakeZentao((req) => {
    if (req.url === '/zentao/api.php/v2/users/login') {
      const { account, password } = JSON.parse(req.body);
      return account === 'qa' && password === 'pw'
        ? { status: 200, body: { status: 'success', token: 't1' } }
        : {
            status: 200,
            body: {
              status: 'failed',
              reason: '登录失败，请检查您的用户名或密码是否填写正确。',
            },
          };
    }
    if (
      req.url === '/zentao/api.php/v2/bugs' &&
      req.method === 'POST' &&
      req.headers.token === 't1'
    )
      return { status: 200, body: { status: 'success', id: 321 } };
    if (req.url === '/zentao/api.php/v2/bugs/321' && req.headers.token === 't1')
      return {
        status: 200,
        body: {
          bug: {
            id: 321,
            status: 'resolved',
            resolution: 'fixed',
            assignedTo: { account: 'dev1' },
            module: 0,
          },
        },
      };
    if (req.url === '/zentao/user-login.html')
      return {
        status: 200,
        headers: { 'Set-Cookie': 'zentaosid=abc; path=/' },
      };
    if (req.url === '/zentao/user-login.json')
      return req.headers.cookie?.includes('zentaosid=abc')
        ? {
            status: 200,
            body: { status: 'success', token: 'w' },
            headers: { 'Set-Cookie': 'za=qa; path=/' },
          }
        : { status: 200, body: { status: 'fail' } };
    if (req.url === '/zentao/file-ajaxUpload-0-bug-321.html')
      return req.headers.cookie?.includes('zentaosid=abc') &&
        req.headers.referer === 'http://zentao.test/zentao/bug-view-321.html'
        ? { status: 200, body: { result: 'success' } }
        : { status: 200, body: { result: 'fail' } };
    return null;
  });
  const client = new ZentaoClient(
    { baseUrl: fake.base + '/', account: 'qa', password: 'pw' },
    fake.transport,
  );
  const built = buildBugDraft({
    finding: finding(),
    cases: [],
    settings,
    attachmentIds: [],
  });
  const created = await client.createBug(7, built.draft);
  assert.equal(created.id, '321');
  const sent = JSON.parse(fake.seen.find((r) => r.url.endsWith('/bugs')).body);
  assert.equal(sent.productID, 7);
  assert.deepEqual(sent.openedBuild, ['trunk']);
  assert.equal(sent.assignedTo, 'dev1');
  assert.match(sent.steps, /^<p>【步骤】<\/p>/);
  const errors = await client.attach('321', [
    {
      name: '截图1.png',
      mediaType: 'image/png',
      bytes: Buffer.from('89504e470d0a1a0a', 'hex'),
    },
  ]);
  assert.deepEqual(errors, []);
  const upload = fake.seen.find((r) => r.url.includes('ajaxUpload'));
  assert.match(upload.body, /name="imgFile"; filename="/);
  assert.deepEqual(await client.bug('321'), {
    status: 'resolved',
    resolution: 'fixed',
    assignedTo: 'dev1',
    module: null,
  });
  // The password only went to the two login requests.
  const carrying = fake.seen.filter((r) => r.body.includes('pw'));
  assert.deepEqual(carrying.map((r) => r.url).sort(), [
    '/zentao/api.php/v2/users/login',
    '/zentao/user-login.json',
  ]);
});

test('a ZenTao in GET request mode gets index.php URLs for sign-in, upload and links', async () => {
  const fake = fakeZentao((req) => {
    if (req.url === '/zentao/')
      return {
        status: 302,
        headers: { Location: '/zentao/index.php?m=user&f=login&referer=Lw==' },
      };
    if (req.url === '/zentao/index.php?m=user&f=login')
      return { status: 200, headers: { 'Set-Cookie': 'zentaosid=g1; path=/' } };
    if (req.url === '/zentao/index.php?m=user&f=login&t=json')
      return req.headers.cookie?.includes('zentaosid=g1')
        ? { status: 200, body: { status: 'success', token: 'w' } }
        : { status: 200, body: { status: 'failed' } };
    if (
      req.url ===
      '/zentao/index.php?m=file&f=ajaxUpload&uid=0&objectType=bug&objectID=5'
    )
      return req.headers.referer ===
        'http://zentao.test/zentao/index.php?m=bug&f=view&bugID=5'
        ? {
            status: 200,
            body: { error: 0, url: '/index.php?m=file&f=read&t=png&fileID=1' },
          }
        : { status: 200, body: { result: 'fail' } };
    return null;
  });
  const client = new ZentaoClient(
    { baseUrl: fake.base, account: 'qa', password: 'pw' },
    fake.transport,
  );
  const errors = await client.attach('5', [
    {
      name: '截图1.png',
      mediaType: 'image/png',
      bytes: Buffer.from('89504e470d0a1a0a', 'hex'),
    },
  ]);
  assert.deepEqual(errors, []);
  assert.equal(
    await client.viewUrl('5'),
    'http://zentao.test/zentao/index.php?m=bug&f=view&bugID=5',
  );
  assert.ok(fake.seen.every((r) => !r.url.includes('.html')));
});

test('a failed upload is reported, not thrown', async () => {
  const fake = fakeZentao((req) => {
    if (req.url === '/zentao/user-login.html') return { status: 200 };
    if (req.url === '/zentao/user-login.json')
      return { status: 200, body: { status: 'success' } };
    if (req.url.includes('ajaxUpload'))
      return { status: 200, body: { result: 'fail' } };
    return null;
  });
  const client = new ZentaoClient(
    { baseUrl: fake.base, account: 'qa', password: 'pw' },
    fake.transport,
  );
  const errors = await client.attach('5', [
    { name: '截图1.png', mediaType: 'image/png', bytes: Buffer.from('x') },
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /截图1\.png 上传失败/);
});

test('a v2 "fail" reply is a rejection, and v1 tokens still work for login', async () => {
  const fake = fakeZentao((req) => {
    if (req.url === '/zentao/api.php/v2/users/login') return { status: 404 };
    if (req.url === '/zentao/api.php/v1/tokens')
      return { status: 201, body: { token: 't9' } };
    if (req.url === '/zentao/api.php/v2/bugs')
      return {
        status: 200,
        body: { status: 'failed', reason: '影响版本不能为空' },
      };
    return null;
  });
  const client = new ZentaoClient(
    { baseUrl: fake.base, account: 'qa', password: 'pw' },
    fake.transport,
  );
  assert.equal(await client.token(), 't9');
  const built = buildBugDraft({
    finding: finding(),
    cases: [],
    settings,
    attachmentIds: [],
  });
  await assert.rejects(
    client.createBug(7, built.draft),
    (e) =>
      e instanceof ZentaoError &&
      e.kind === 'rejected' &&
      e.message.includes('影响版本不能为空'),
  );
});

test('a wrong password is an auth error, an unreachable host a network error', async () => {
  // What ZenTao 22.5 answers to a bad login (seen from the 66 API container).
  const wrong = fakeZentao(() => ({
    status: 200,
    body: {
      status: 'failed',
      reason: '登录失败，请检查您的用户名或密码是否填写正确。',
    },
  }));
  const client = new ZentaoClient(
    { baseUrl: wrong.base, account: 'qa', password: 'bad' },
    wrong.transport,
  );
  await assert.rejects(
    client.token(),
    (e) => e instanceof ZentaoError && e.kind === 'auth',
  );
  // One login attempt per wrong password, not one per API version.
  assert.equal(wrong.seen.length, 1);
  const refused = new ZentaoClient(
    { baseUrl: 'http://zentao.test/zentao', account: 'qa', password: 'pw' },
    async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' },
      });
    },
  );
  await assert.rejects(
    refused.token(),
    (e) =>
      e instanceof ZentaoError && e.kind === 'network' && e.maybeSent === false,
  );
  const offline = fakeZentao(() => 'offline');
  const unreachable = new ZentaoClient(
    { baseUrl: offline.base, account: 'qa', password: 'pw' },
    offline.transport,
  );
  // No cause: it may have been sent (a timeout or a dropped answer).
  await assert.rejects(
    unreachable.token(),
    (e) =>
      e instanceof ZentaoError && e.kind === 'network' && e.maybeSent === true,
  );
});
