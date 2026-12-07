import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { validateContract } from '@localqa/contracts';
import {
  captureBrowserSnapshot,
  normalizeSameOriginHref,
  scrubSnapshotNodeCaptions,
} from '../dist/index.js';

const baseNode = (overrides = {}) => ({
  nodeId: 'main_node_0',
  frameId: 'main',
  role: 'link',
  name: '系统配置',
  text: '系统配置',
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 80, height: 24 },
  ...overrides,
});

function fakePage(displayUrl, links, baseUri = displayUrl) {
  class Element {
    constructor(tagName, attributes = {}, textContent = '') {
      this.tagName = tagName;
      this.attributes = attributes;
      this.textContent = textContent;
      this.classList = [];
      this.childNodes = textContent
        ? [{ nodeType: 3, nodeValue: textContent }]
        : [];
    }
    getAttribute(key) {
      return this.attributes[key] ?? null;
    }
    hasAttribute(key) {
      return this.getAttribute(key) !== null;
    }
    closest(selector) {
      if (
        selector === '[aria-hidden="true"]' &&
        this.getAttribute('aria-hidden') === 'true'
      )
        return this;
      if (
        selector.includes('[data-sensitive="true"]') &&
        this.attributes.insidePrivate === true
      )
        return this;
      return null;
    }
    getRootNode() {
      return document;
    }
    matches(selector) {
      return selector === ':disabled'
        ? this.hasAttribute('disabled')
        : selector.split(',').some((part) => {
            const item = part.trim();
            return (
              item === this.tagName ||
              (item === 'a[href]' &&
                this.tagName === 'a' &&
                this.hasAttribute('href')) ||
              (/^\[(?:role|data-testid|data-test)\]$/.test(item) &&
                this.hasAttribute(item.slice(1, -1)))
            );
          });
    }
    getBoundingClientRect() {
      return this.attributes.hidden
        ? { left: 0, top: 0, width: 0, height: 0 }
        : { left: 0, top: 0, width: 100, height: 28 };
    }
  }
  const elements = links.map(
    ({ tag = 'a', text = '链接', ...attrs }) => new Element(tag, attrs, text),
  );
  const document = {
    baseURI: baseUri,
    querySelectorAll: () => elements,
  };
  const dom = createContext({
    document,
    window: {
      getComputedStyle: (el) => ({
        display: el.hasAttribute('hidden') ? 'none' : 'block',
        visibility: 'visible',
        opacity: '1',
      }),
    },
    Element,
    HTMLButtonElement: class extends Element {},
    HTMLInputElement: class extends Element {},
    HTMLSelectElement: class extends Element {},
    HTMLTextAreaElement: class extends Element {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const frame = {
    url: () => displayUrl,
    async evaluateHandle(fn, args) {
      const value = runInContext(`(${fn})`, dom)(args);
      return {
        value,
        evaluate: async (inspect, handle) => inspect(value, handle?.value),
        dispose: async () => {},
      };
    },
  };
  return {
    url: () => displayUrl,
    title: async () => 'Fixture Nav',
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => [frame],
    mainFrame: () => frame,
  };
}

test('SnapshotNode.href contract accepts bounded HTTP(S) URLs and rejects invalid values', () => {
  for (const [fields, ok] of [
    [{}, true],
    [{ href: 'https://fixture.test/system/users' }, true],
    [{ href: 'http://localqa-fixture-agy:8080/fix-01-table.html' }, true],
    [{ href: '' }, false],
    [{ href: '#details' }, false],
    [{ href: 'javascript:void(0)' }, false],
    [{ href: 'mailto:ops@fixture.test' }, false],
    [{ href: null }, false],
    [{ href: `https://fixture.test/${'a'.repeat(2040)}` }, false],
  ]) {
    assert.equal(
      validateContract('SnapshotNode', baseNode(fields)).success,
      ok,
      JSON.stringify(fields),
    );
  }
});

test('normalizeSameOriginHref enforces same-origin, blocks pseudo schemes/fragments, and scrubs secrets', () => {
  const baseUrl = 'https://fixture.test/workbench/index.html';
  const mainOrigin = 'https://fixture.test';
  const savedSecret = 'fixture-remembered-secret-99';
  const redact = (value) => value.replaceAll(savedSecret, '•');

  assert.equal(
    normalizeSameOriginHref('fix-01-table.html', { baseUrl, mainOrigin }),
    'https://fixture.test/workbench/fix-01-table.html',
  );
  assert.equal(
    normalizeSameOriginHref('/system/users?page=2&sort=asc', {
      baseUrl,
      mainOrigin,
    }),
    'https://fixture.test/system/users?page=2&sort=asc',
  );
  assert.equal(
    normalizeSameOriginHref('//fixture.test/audit', { baseUrl, mainOrigin }),
    'https://fixture.test/audit',
  );

  // Strip userinfo, fragment, sensitive query params, and remembered credentials
  const scrubbed = normalizeSameOriginHref(
    `https://admin:topSecret@fixture.test/orders/${savedSecret}?page=1&access_token=rawTok&filter=${savedSecret}#oauth_token=fragSecret`,
    { baseUrl, mainOrigin, redact },
  );
  assert.equal(
    scrubbed,
    'https://fixture.test/orders/%E2%80%A2?page=1&access_token=%5Bredacted%5D&filter=%E2%80%A2',
  );
  assert.doesNotMatch(
    scrubbed,
    /admin|topSecret|rawTok|fragSecret|fixture-remembered-secret-99/u,
  );

  // Reject cross-origin, null origin, empty/fragment anchors, and pseudo protocols
  for (const invalid of [
    '',
    '   ',
    '#',
    '#details',
    '#/spa/hash',
    'https://evil.test/phish',
    'http://fixture.test/downgrade',
    'https://fixture.test:8443/other-port',
    '//evil.test/protocol-relative',
    'javascript:void(0)',
    '  JAVASCRIPT:alert(1)',
    'mailto:ops@fixture.test',
    'tel:+8613800000000',
    'data:text/html,<h1>x</h1>',
    'blob:https://fixture.test/1234',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    '/bad\u0000path',
    `/${'x'.repeat(2050)}`,
  ]) {
    assert.equal(
      normalizeSameOriginHref(invalid, { baseUrl, mainOrigin }),
      undefined,
      invalid,
    );
  }
  assert.equal(
    normalizeSameOriginHref('/orders', {
      baseUrl: 'about:blank',
      mainOrigin: 'null',
    }),
    undefined,
  );
});

test('captureBrowserSnapshot projects normalized href only on visible non-sensitive same-origin links', async () => {
  const secret = 'fixture-vault-pass-42';
  const page = fakePage('http://localqa-fixture-agy:8080/', [
    { href: 'fix-03-form.html', text: '表单输入与校验' },
    {
      href: '/system/users?tab=list&token=raw-jwt-val&q=fixture-vault-pass-42#top',
      text: '用户管理',
    },
    { href: 'https://external.example/docs', text: '外部文档' },
    { href: '#', text: '空锚点' },
    { href: '#tab-details', text: '页内详情标签' },
    { href: 'javascript:void(0)', text: '脚本链接' },
    { href: 'mailto:sec@example.com', text: '联系邮箱' },
    { href: '/hidden-admin', text: '隐藏入口', hidden: 'true' },
    {
      href: '/private-link',
      text: '敏感区域链接',
      'data-sensitive': 'true',
    },
    { href: '/inside-private', text: '私密容器链接', insidePrivate: true },
    { tag: 'button', text: '普通按钮' },
  ]);
  const snapshot = await captureBrowserSnapshot(page, {
    recorder: {
      redactAuthenticationText: (text) => text.replaceAll(secret, '•'),
      takeDialogs: () => [],
      takeDownloads: async () => [],
      getSnapshotSummaries: () => ({
        networkSummary: [],
        consoleSummary: [],
        truncated: false,
        redacted: true,
      }),
    },
  });
  assert.equal(validateContract('BrowserSnapshot', snapshot).success, true);

  const byText = new Map(snapshot.nodes.map((n) => [n.name, n]));
  assert.equal(
    byText.get('表单输入与校验')?.href,
    'http://localqa-fixture-agy:8080/fix-03-form.html',
  );
  assert.equal(
    byText.get('用户管理')?.href,
    'http://localqa-fixture-agy:8080/system/users?tab=list&token=%5Bredacted%5D&q=%E2%80%A2',
  );
  for (const excluded of [
    '外部文档',
    '空锚点',
    '页内详情标签',
    '脚本链接',
    '联系邮箱',
    '隐藏入口',
    '普通按钮',
  ]) {
    assert.equal(byText.get(excluded)?.href, undefined, excluded);
  }
  for (const node of snapshot.nodes) {
    if (node.sensitive) assert.equal(node.href, undefined);
  }
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /raw-jwt-val|fixture-vault-pass-42/u,
  );

  // A cross-origin <base href> is rejected rather than misattributed to mainOrigin
  const hijackedBase = await captureBrowserSnapshot(
    fakePage(
      'http://localqa-fixture-agy:8080/',
      [{ href: 'fix-03-form.html', text: '被劫持基准路径' }],
      'https://evil.example/sub/',
    ),
  );
  assert.equal(hijackedBase.nodes[0]?.href, undefined);

  // scrubSnapshotNodeCaptions hides href when hide=true (private auth target)
  const hiddenTarget = scrubSnapshotNodeCaptions(
    baseNode({ href: 'https://fixture.test/account?user=alice' }),
    (v) => v.replaceAll('alice', '•'),
    true,
  );
  assert.equal(hiddenTarget.href, undefined);
  const redactedTarget = scrubSnapshotNodeCaptions(
    baseNode({ href: 'https://fixture.test/account?user=alice' }),
    (v) => v.replaceAll('alice', '•'),
    false,
  );
  assert.equal(
    redactedTarget.href,
    'https://fixture.test/account?user=%E2%80%A2',
  );

  // Minimal mock pages without page.mainFrame() (e.g., empty frames() doubles) still succeed
  const framelessSnap = await captureBrowserSnapshot({
    url: () => 'https://fixture.test/dialogs',
    title: async () => 'Dialogs',
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => [],
  });
  assert.equal(framelessSnap.displayUrl, 'https://fixture.test/dialogs');
  assert.deepEqual(framelessSnap.nodes, []);
});
