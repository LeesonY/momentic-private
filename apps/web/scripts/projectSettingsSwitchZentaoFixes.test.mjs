import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

function componentHarness(path, exportName, imports, initialProps) {
  let instance = { hooks: [], effects: [] };
  let cursor = 0;
  let pendingEffects = [];
  let root;
  let props = initialProps;

  const depsChanged = (previous, next) =>
    !previous ||
    !next ||
    previous.length !== next.length ||
    next.some((item, index) => !Object.is(item, previous[index]));

  const React = {
    Fragment: 'Fragment',
    createElement: (type, attributes, ...children) => ({
      type,
      props: { ...attributes, children },
    }),
    useState(initial) {
      const hooks = instance.hooks;
      const index = cursor++;
      if (!(index in hooks)) {
        hooks[index] = {
          value: typeof initial === 'function' ? initial() : initial,
        };
      }
      const hook = hooks[index];
      return [
        hook.value,
        (next) => {
          hook.value = typeof next === 'function' ? next(hook.value) : next;
        },
      ];
    },
    useRef(initial) {
      const hooks = instance.hooks;
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },
    useCallback(callback, dependencies) {
      const hooks = instance.hooks;
      const index = cursor++;
      const previous = hooks[index];
      if (!previous || depsChanged(previous.dependencies, dependencies)) {
        hooks[index] = { callback, dependencies };
      }
      return hooks[index].callback;
    },
    useEffect(effect, dependencies) {
      const effects = instance.effects;
      const index = cursor++;
      const previous = effects[index];
      if (!previous || depsChanged(previous.dependencies, dependencies)) {
        pendingEffects.push(() => {
          effects[index]?.cleanup?.();
          const cleanup = effect();
          effects[index] = { dependencies, cleanup };
        });
      }
    },
  };

  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const compiled = transformSync(source, { loader: 'tsx', format: 'cjs' }).code;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(
    (specifier) => {
      if (specifier === 'react') return React;
      if (!(specifier in imports)) {
        throw new Error(`Unexpected offline import: ${specifier}`);
      }
      return imports[specifier];
    },
    module,
    module.exports,
  );

  const render = () => {
    cursor = 0;
    pendingEffects = [];
    root = module.exports[exportName](props);
    for (const runEffect of pendingEffects) runEffect();
    return root;
  };
  const nodes = () => {
    const result = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object' || !('type' in node)) return;
      result.push(node);
      walk(node.props.children);
      walk(node.props.footer);
      walk(node.props.actions);
    };
    walk(root);
    return result;
  };
  const find = (predicate) => {
    const found = nodes().filter(predicate);
    assert.equal(found.length, 1, 'expected exactly one matching element');
    return found[0];
  };
  const findTestId = (testId) =>
    find(
      (node) =>
        node.props['data-testid'] === testId ||
        node.props.testId === testId ||
        node.props.id === testId,
    );
  const change = (testId, value) => {
    const node = findTestId(testId);
    assert.notEqual(node.props.disabled, true);
    node.props.onChange({ target: { value, checked: value } });
    render();
  };
  const click = (testId) => {
    const node = findTestId(testId);
    assert.notEqual(node.props.disabled, true);
    node.props.onClick();
    render();
  };
  const submit = (testId) => {
    const node = findTestId(testId);
    node.props.onSubmit({ preventDefault() {} });
    render();
  };
  render();
  return {
    change,
    click,
    find,
    findTestId,
    nodes,
    render,
    remount(nextProps) {
      for (const effect of instance.effects) effect?.cleanup?.();
      instance = { hooks: [], effects: [] };
      props = { ...props, ...nextProps };
      render();
    },
    setProps(nextProps) {
      props = { ...props, ...nextProps };
      render();
    },
    submit,
  };
}

function uiImports(names) {
  return Object.fromEntries(
    names.map((name) => [`../ui/${name}.tsx`, { [name]: name }]),
  );
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function settle(harness) {
  for (let index = 0; index < 6; index++) {
    await Promise.resolve();
    harness.render();
  }
}

function textContent(value) {
  if (Array.isArray(value)) return value.map(textContent).join('');
  if (value === null || value === undefined || typeof value === 'boolean') {
    return '';
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'object' && 'props' in value) {
    return textContent(value.props.children);
  }
  return '';
}

function notificationSettings(projectId) {
  return {
    projectId,
    enabled: false,
    channel: null,
    hasWebhook: false,
    hasSecret: true,
    notifyFinished: true,
    notifyQuestions: true,
    version: 1,
  };
}

function zentaoSettings(projectId, overrides = {}) {
  return {
    projectId,
    enabled: false,
    baseUrl: 'https://zentao.example.invalid/zentao',
    account: 'qa-user',
    hasPassword: true,
    productId: 1,
    moduleId: null,
    openedBuild: 'trunk',
    developerAccount: null,
    productOwnerAccount: null,
    version: 1,
    ...overrides,
  };
}

function apiKey(projectId, overrides = {}) {
  return {
    id: `key-${projectId}`,
    projectId,
    name: `Key ${projectId}`,
    scope: ['runs:read'],
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
}

function project(projectId) {
  return { id: projectId, status: 'active' };
}

function projectCardHarness(name, exportName, client, props) {
  return componentHarness(
    `../src/components/${name}.tsx`,
    exportName,
    {
      '../../api/index.ts': { defaultApiClient: client },
      ...uiImports([
        'Section',
        'Field',
        'Alert',
        'AppIcon',
        'Modal',
        'EmptyState',
      ]),
      '../../api/pagination.ts': {
        readAllPages: async (load) => (await load({ limit: 100 })).items,
      },
    },
    props,
  );
}

test('Zentao input changes require a fresh password and strictly validate the URL', async () => {
  const initial = zentaoSettings('project-a');
  const updates = [];
  const client = {
    getZentaoSettings: async () => initial,
    updateZentaoSettings: async (_projectId, payload) => {
      updates.push(payload);
      return zentaoSettings('project-a', {
        ...initial,
        baseUrl: payload.baseUrl ?? initial.baseUrl,
        account: payload.account ?? initial.account,
        hasPassword: Boolean(payload.password) || initial.hasPassword,
        version: initial.version + updates.length,
      });
    },
    checkZentao: async () => ({
      ok: true,
      account: 'qa-user',
      productName: '示例产品',
      message: '连接成功',
    }),
  };
  const harness = projectCardHarness(
    'environments/ZentaoSettingsCard',
    'ZentaoSettingsCard',
    client,
    { projectId: 'project-a', canEdit: true },
  );
  await settle(harness);

  harness.change('zentao-base-url', 'https://new.example.invalid/zentao');
  const passwordField = harness.find(
    (node) => node.type === 'Field' && node.props.htmlFor === 'zentao-password',
  );
  assert.equal(passwordField.props.required, true);
  assert.equal(passwordField.props.hint, '改了地址或账号需要重新填写密码');
  harness.submit('zentao-settings-form');
  assert.equal(
    textContent(harness.findTestId('zentao-save-error')),
    '改了地址或账号需要重新填写密码',
  );
  assert.equal(updates.length, 0);

  harness.change('zentao-base-url', initial.baseUrl);
  harness.change('zentao-account', 'changed-account');
  harness.submit('zentao-settings-form');
  assert.equal(
    textContent(harness.findTestId('zentao-save-error')),
    '改了地址或账号需要重新填写密码',
  );
  assert.equal(updates.length, 0);

  harness.change('zentao-password', 'fresh-password');
  for (const invalidUrl of [
    'ftp://zentao.example.invalid/path',
    'https://user:pass@zentao.example.invalid/path',
    'https://zentao.example.invalid/path?query=1',
    'https://zentao.example.invalid/path?',
    'https://zentao.example.invalid/path#fragment',
    'https://zentao.example.invalid/path#',
    'https://zentao.example.invalid:',
    'https://zentao.example.invalid/a\\b',
  ]) {
    harness.change('zentao-base-url', invalidUrl);
    harness.submit('zentao-settings-form');
    assert.match(
      textContent(harness.findTestId('zentao-save-error')),
      /仅支持 http\(s\):\/\/host\[:port\]\[\/path\]/,
      invalidUrl,
    );
    assert.equal(updates.length, 0, invalidUrl);
  }

  const acceptedUrl = 'http://zentao.example.invalid:8080/zentao';
  harness.change('zentao-base-url', acceptedUrl);
  harness.submit('zentao-settings-form');
  await settle(harness);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].baseUrl, acceptedUrl);
  assert.equal(updates[0].account, 'changed-account');
  assert.equal(updates[0].password, 'fresh-password');
});

test('enabling an unconfigured ZenTao integration requires all connection details and a password', async () => {
  const emptySettings = zentaoSettings('project-a', {
    enabled: false,
    baseUrl: null,
    account: null,
    productId: null,
    hasPassword: false,
  });
  const updates = [];
  const client = {
    getZentaoSettings: async () => emptySettings,
    updateZentaoSettings: async (_projectId, payload) => {
      updates.push(payload);
      return emptySettings;
    },
    checkZentao: async () => ({
      ok: false,
      account: null,
      productName: null,
      message: '未配置',
    }),
  };
  const harness = projectCardHarness(
    'environments/ZentaoSettingsCard',
    'ZentaoSettingsCard',
    client,
    { projectId: 'project-a', canEdit: true },
  );
  await settle(harness);

  harness.change('zentao-enabled', true);
  harness.submit('zentao-settings-form');
  assert.equal(
    textContent(harness.findTestId('zentao-save-error')),
    '启用禅道需要填齐地址、账号、密码和产品 ID。',
  );
  assert.equal(updates.length, 0);

  harness.change('zentao-base-url', 'https://zentao.example.invalid');
  harness.change('zentao-account', 'qa-user');
  harness.change('zentao-product-id', '1');
  harness.submit('zentao-settings-form');
  assert.equal(
    textContent(harness.findTestId('zentao-save-error')),
    '改了地址或账号需要重新填写密码',
  );
  assert.equal(updates.length, 0);
});

for (const action of ['save', 'clearSecret', 'test']) {
  test(`Notification project switch resets ${action} and fences stale requests`, async () => {
    const requests = { a: deferred(), b: deferred() };
    const client = {
      getNotificationSettings: async (projectId) =>
        notificationSettings(projectId),
      updateNotificationSettings: (projectId) =>
        requests[projectId === 'project-a' ? 'a' : 'b'].promise,
      testNotification: (projectId) =>
        requests[projectId === 'project-a' ? 'a' : 'b'].promise,
    };
    const harness = projectCardHarness(
      'environments/NotificationSettingsCard',
      'NotificationSettingsCard',
      client,
      { projectId: 'project-a', canEdit: true },
    );
    await settle(harness);

    const startAction = () => {
      if (action === 'save') harness.submit('notification-settings-form');
      if (action === 'clearSecret') {
        harness.click('btn-clear-notification-secret');
      }
      if (action === 'test') harness.click('btn-test-notification');
    };
    const busyLabel = {
      save: ['btn-save-notification', '保存中…'],
      clearSecret: ['btn-clear-notification-secret', '清除中…'],
      test: ['btn-test-notification', '发送中…'],
    }[action];

    startAction();
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    harness.setProps({ projectId: 'project-b' });
    await settle(harness);
    assert.notEqual(
      textContent(harness.findTestId(busyLabel[0])),
      busyLabel[1],
    );

    startAction();
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    requests.a.resolve(
      action === 'test'
        ? { ok: true, message: '来自旧项目', account: null, productName: null }
        : notificationSettings('project-a'),
    );
    await settle(harness);
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    assert.equal(
      harness.nodes().some((node) => textContent(node).includes('来自旧项目')),
      false,
    );

    requests.b.resolve(
      action === 'test'
        ? { ok: true, message: '来自新项目', account: null, productName: null }
        : notificationSettings('project-b'),
    );
    await settle(harness);
    assert.notEqual(
      textContent(harness.findTestId(busyLabel[0])),
      busyLabel[1],
    );
  });
}

for (const action of ['save', 'check']) {
  test(`Zentao project switch resets ${action} and fences stale requests`, async () => {
    const requests = { a: deferred(), b: deferred() };
    const client = {
      getZentaoSettings: async (projectId) => zentaoSettings(projectId),
      updateZentaoSettings: (projectId) =>
        requests[projectId === 'project-a' ? 'a' : 'b'].promise,
      checkZentao: (projectId) =>
        requests[projectId === 'project-a' ? 'a' : 'b'].promise,
    };
    const harness = projectCardHarness(
      'environments/ZentaoSettingsCard',
      'ZentaoSettingsCard',
      client,
      { projectId: 'project-a', canEdit: true },
    );
    await settle(harness);

    const startAction = () => {
      if (action === 'save') harness.submit('zentao-settings-form');
      if (action === 'check') harness.click('btn-check-zentao');
    };
    const busyLabel =
      action === 'save'
        ? ['btn-save-zentao', '保存中…']
        : ['btn-check-zentao', '测试中…'];

    startAction();
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    harness.setProps({ projectId: 'project-b' });
    await settle(harness);
    assert.notEqual(
      textContent(harness.findTestId(busyLabel[0])),
      busyLabel[1],
    );

    startAction();
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    requests.a.resolve(
      action === 'check'
        ? {
            ok: false,
            account: null,
            productName: null,
            message: '来自旧项目',
          }
        : zentaoSettings('project-a'),
    );
    await settle(harness);
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    assert.equal(
      harness.nodes().some((node) => textContent(node).includes('来自旧项目')),
      false,
    );

    requests.b.resolve(
      action === 'check'
        ? {
            ok: true,
            account: 'qa-user',
            productName: '新项目产品',
            message: '来自新项目',
          }
        : zentaoSettings('project-b'),
    );
    await settle(harness);
    assert.notEqual(
      textContent(harness.findTestId(busyLabel[0])),
      busyLabel[1],
    );
  });
}

for (const action of ['create', 'revoke']) {
  test(`API key project switch resets ${action} and fences stale requests`, async () => {
    const requests = { a: deferred(), b: deferred() };
    const client = {
      listApiKeys: async (projectId) => ({
        items: [apiKey(projectId)],
        nextCursor: null,
      }),
      createApiKey: (projectId) =>
        requests[projectId === 'project-a' ? 'a' : 'b'].promise,
      revokeApiKey: (id) => {
        if (id === 'created-a' || id === 'created-b') {
          return Promise.resolve(
            apiKey(id === 'created-a' ? 'project-a' : 'project-b'),
          );
        }
        return requests[id === 'key-project-a' ? 'a' : 'b'].promise;
      },
    };
    const harness = projectCardHarness(
      'members/ApiKeysSection',
      'ApiKeysSection',
      client,
      {
        project: project('project-a'),
        currentUser: { id: 'admin', globalRole: 'admin' },
        members: [],
      },
    );
    await settle(harness);

    const startAction = (projectId) => {
      if (action === 'create') {
        harness.click('btn-open-create-api-key');
        harness.change('api-key-name-input', `New ${projectId}`);
        harness.submit('create-api-key-form');
      } else {
        harness.click(`btn-revoke-api-key-key-${projectId}`);
        harness.click('btn-confirm-revoke-api-key');
      }
    };
    const busyLabel =
      action === 'create'
        ? ['btn-submit-create-api-key', '创建中…']
        : ['btn-confirm-revoke-api-key', '吊销中…'];

    startAction('project-a');
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    harness.setProps({ project: project('project-b') });
    await settle(harness);
    assert.equal(
      harness
        .nodes()
        .some((node) => node.props['data-testid'] === busyLabel[0]),
      false,
    );

    startAction('project-b');
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    if (action === 'create') {
      requests.a.resolve({
        key: apiKey('project-a', { id: 'created-a', name: 'Old project key' }),
        token: 'old-project-token',
      });
    } else {
      requests.a.resolve(
        apiKey('project-a', {
          revokedAt: '2026-02-01T00:00:00.000Z',
        }),
      );
    }
    await settle(harness);
    assert.equal(textContent(harness.findTestId(busyLabel[0])), busyLabel[1]);
    assert.equal(
      harness
        .nodes()
        .some((node) => textContent(node).includes('Old project key')),
      false,
    );

    if (action === 'create') {
      requests.b.resolve({
        key: apiKey('project-b', { id: 'created-b', name: 'New project key' }),
        token: 'new-project-token',
      });
    } else {
      requests.b.resolve(
        apiKey('project-b', {
          revokedAt: '2026-02-02T00:00:00.000Z',
        }),
      );
    }
    await settle(harness);
    assert.equal(
      harness
        .nodes()
        .some((node) => textContent(node).includes('New project key')),
      action === 'create',
    );
    assert.equal(
      harness
        .nodes()
        .some((node) => node.props['data-testid'] === busyLabel[0]),
      false,
    );
  });
}

for (const revokeFails of [false, true]) {
  test(`late API key creation is revoked and its safe notice returns to the original project (${revokeFails ? 'revoke failure' : 'success'})`, async () => {
    const createRequest = deferred();
    const revokeRequest = deferred();
    const revokeCalls = [];
    const client = {
      listApiKeys: async (projectId) => ({
        items: [apiKey(projectId)],
        nextCursor: null,
      }),
      createApiKey: () => createRequest.promise,
      revokeApiKey: (id) => {
        revokeCalls.push(id);
        return revokeRequest.promise;
      },
    };
    const harness = projectCardHarness(
      'members/ApiKeysSection',
      'ApiKeysSection',
      client,
      {
        project: project('project-a'),
        currentUser: { id: 'admin', globalRole: 'admin' },
        members: [],
      },
    );
    await settle(harness);

    harness.click('btn-open-create-api-key');
    harness.change('api-key-name-input', 'Late key');
    harness.submit('create-api-key-form');
    harness.remount({ project: project('project-b') });
    await settle(harness);

    const returnedKeyId = 'late-created-key-id';
    const returnedToken = 'must-never-be-displayed-or-logged';
    createRequest.resolve({
      key: apiKey('project-a', {
        id: returnedKeyId,
        name: 'Late key',
      }),
      token: returnedToken,
    });
    await settle(harness);
    assert.deepEqual(revokeCalls, [returnedKeyId]);
    assert.equal(
      harness
        .nodes()
        .some(
          (node) =>
            node.props['data-testid'] === `api-key-row-${returnedKeyId}`,
        ),
      false,
    );
    assert.equal(
      harness
        .nodes()
        .some((node) => node.props['data-testid'] === 'api-key-token-modal'),
      false,
    );
    assert.equal(
      harness.nodes().map(textContent).join('').includes(returnedToken),
      false,
    );

    if (revokeFails) {
      revokeRequest.reject(new Error('revoke failed'));
    } else {
      revokeRequest.resolve(
        apiKey('project-a', {
          id: returnedKeyId,
          name: 'Late key',
          revokedAt: '2026-02-03T00:00:00.000Z',
        }),
      );
    }
    await settle(harness);
    assert.equal(
      harness.nodes().some((node) => node.props.testId === 'api-keys-notice'),
      false,
    );

    harness.remount({ project: project('project-a') });
    await settle(harness);
    assert.equal(
      harness
        .nodes()
        .some(
          (node) =>
            node.props['data-testid'] === `api-key-row-${returnedKeyId}`,
        ),
      false,
    );

    const notice = harness.findTestId('api-keys-notice');
    assert.match(
      textContent(notice),
      revokeFails ? /自动吊销失败，请返回原项目手动吊销该密钥/ : /已自动吊销/,
    );
    assert.equal(notice.props.tone, revokeFails ? 'warning' : 'success');
    assert.equal(
      harness.nodes().map(textContent).join('').includes(returnedToken),
      false,
    );
  });
}
