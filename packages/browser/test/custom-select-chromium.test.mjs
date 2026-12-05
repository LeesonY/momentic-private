/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const OPTION =
  '<li class="el-select-dropdown__item"><span>已分析事件</span></li>';
const PREFIX =
  '<li class="el-select-dropdown__item"><span>已分析事件详情</span></li>';
const elementPage = (
  scenario,
) => `<!doctype html><html><head><meta charset="utf-8"><style>
  .el-select { width: 200px; }
  .el-input__inner { width: 180px; height: 30px; }
  .el-select-dropdown { position: absolute; z-index: 10; top: 55px; left: 8px; width: 200px; background: white; border: 1px solid black; }
  .old { left: 320px; }
  .el-select-dropdown__item { height: 28px; }
  .el-select-dropdown__item > button { width: 100%; height: 100%; }
</style></head><body>
<form id="filter" method="post" action="/submit">
  <div class="el-select"><div class="el-input el-input--suffix">
    <input class="el-input__inner" data-testid="element-trigger" readonly placeholder="事件状态" value="全部事件">
    <i class="el-select__caret"></i>
  </div>
  <div id="layer" class="el-select-dropdown el-popper" hidden><ul>
    ${PREFIX}
    ${
      scenario === 'missing'
        ? `<li hidden class="el-select-dropdown__item">已分析事件</li>`
        : scenario === 'ambiguous'
          ? OPTION + OPTION
          : scenario === 'submit'
            ? '<li class="el-select-dropdown__item"><button form="filter">已分析事件</button></li>'
            : OPTION
    }
  </ul></div></div>
  <button type="submit">提交</button>
</form>
<div class="el-select-dropdown el-popper old" ${scenario === 'late-owner' ? 'hidden' : ''}><ul>${OPTION}</ul></div>
<script>
  const trigger = document.querySelector('[data-testid="element-trigger"]');
  const layer = document.getElementById('layer');
  const scenario = ${JSON.stringify(scenario)};
  const filter = document.getElementById('filter');
  const decoy = document.querySelector('.old');
  window.fixture = { opened: 0, picked: 0, submitted: 0, other: 0 };
  filter.addEventListener('submit', (event) => { event.preventDefault(); window.fixture.submitted++; });
  decoy.addEventListener('click', () => window.fixture.other++);
  trigger.addEventListener('click', () => {
    window.fixture.opened++;
    trigger.parentElement.classList.add('is-focus');
    if (scenario === 'late-owner') decoy.hidden = false;
    setTimeout(() => {
      document.body.appendChild(layer); // Element UI moves the same owned popper.
      layer.hidden = false;
    }, 150);
  });
  if (scenario === 'dynamic-submit') {
    const row = layer.querySelector('li:last-child');
    row.addEventListener('pointerover', () => {
      row.innerHTML = '<button form="filter">已分析事件</button>';
    }, { once: true });
  }
  layer.addEventListener('click', (event) => {
    const row = event.target.closest('.el-select-dropdown__item');
    if (!row) return;
    const label = row.innerText.trim();
    window.fixture.picked++;
    layer.hidden = true;
    trigger.parentElement.classList.remove('is-focus');
    if (scenario !== 'ignored') setTimeout(() => { trigger.value = label; }, 70);
    if (scenario === 'rollback') setTimeout(() => { trigger.value = '全部事件'; }, 155);
  });
</script></body></html>`;

const ANT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
.ant-select-selector { border: 1px solid; width: 200px; height: 26px; }
.ant-select-selection-search-input { opacity: 0; position: absolute; }
.ant-select-selection-item { pointer-events: none; }
.ant-select-dropdown { position: absolute; top: 50px; background: white; width: 200px; }
.ant-select-item-option { padding: 5px; }
</style></head><body>
<div class="ant-select ant-select-single">
 <div class="ant-select-selector">
  <input class="ant-select-selection-search-input" type="search" role="combobox" aria-label="任务状态" aria-expanded="false" aria-controls="rc-select-list">
  <span class="ant-select-selection-item">待处理</span>
 </div>
</div>
<div class="ant-select ant-select-single" id="other-ant">
 <div class="ant-select-selector">
  <input class="ant-select-selection-search-input" type="search" role="combobox" aria-label="任务状态" aria-controls="other-list">
  <span class="ant-select-selection-item">待处理</span>
 </div>
</div>
<div class="ant-select-dropdown" hidden>
 <div id="rc-select-list" role="listbox" style="height:0;width:0;overflow:hidden"><div role="option">已处理</div></div>
 <div class="rc-virtual-list">
  <div class="ant-select-item ant-select-item-option"><div class="ant-select-item-option-content">已处理</div></div>
 </div>
</div>
<script>
 const selector = document.querySelector('.ant-select-selector');
 const combo = selector.querySelector('input');
 const popup = document.querySelector('.ant-select-dropdown');
 window.fixture = { opened: 0, picked: 0, hiddenOption: 0, other: 0 };
 document.querySelector('#other-ant .ant-select-selector').addEventListener('mousedown', () => window.fixture.other++);
 selector.addEventListener('mousedown', () => {
   window.fixture.opened++;
   selector.parentElement.classList.add('ant-select-open');
   combo.setAttribute('aria-expanded', 'true');
   popup.hidden = false;
 });
 document.querySelector('[role=option]').addEventListener('click', () => window.fixture.hiddenOption++);
 document.querySelector('.ant-select-item-option').addEventListener('click', () => {
   window.fixture.picked++;
   selector.querySelector('.ant-select-selection-item').textContent = '已处理';
   popup.hidden = true;
 });
</script></body></html>`;

const PRIVATE_LABEL = 'SENTINEL_PRIVATE_SELECT_LABEL_79';
const ANT_PRIVATE_PAGE = ANT_PAGE.replace(
  '<span class="ant-select-selection-item">待处理</span>',
  `<span class="ant-select-selection-item" data-testid="private-option" data-sensitive="true">${PRIVATE_LABEL}</span>`,
);

const NATIVE_PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <select data-testid="native-trigger" aria-label="状态"><option value="pending-id">待处理</option><option value="done-id">已处理</option></select>
</body></html>`;

async function host(t) {
  const pages = new Map([
    ...[
      'normal',
      'late-owner',
      'missing',
      'ambiguous',
      'submit',
      'dynamic-submit',
      'ignored',
      'rollback',
    ].map((scenario) => [`/${scenario}`, elementPage(scenario)]),
    ['/ant', ANT_PAGE],
    ['/ant-private', ANT_PRIVATE_PAGE],
    ['/native', NATIVE_PAGE],
  ]);
  const server = createServer((req, res) => {
    const page = pages.get(req.url);
    if (!page) return res.writeHead(404).end();
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(page);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(manager, origin, route, run) {
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
    mode: 'non_submitting',
  });
  try {
    const navigated = await session.executeTool({
      name: 'navigate',
      args: { url: `${origin}/${route}` },
    });
    assert.equal(navigated.status, 'succeeded');
    await run(session, navigated.data);
  } finally {
    await session.close();
  }
}
function choose(session, snapshot, node, value) {
  assert.ok(
    node?.visible && node.enabled,
    'the selectable surface was present in the real snapshot',
  );
  return session.executeTool({
    name: 'select_option',
    args: {
      value,
      target: {
        pageId: snapshot.pageId,
        frameId: node.frameId,
        snapshotId: snapshot.snapshotId,
        nodeId: node.nodeId,
      },
    },
  });
}

test('select_option opens a local Element UI-shaped portal and returns the updated snapshot', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  for (const route of ['normal', 'late-owner']) {
    await t.test(route, async () =>
      fixture(manager, origin, route, async (session, snapshot) => {
        const node = snapshot.nodes.find(
          (item) => item.nodeId === 'testid_element-trigger',
        );
        assert.equal(node?.value, '全部事件');
        const selected = await choose(session, snapshot, node, '已分析事件');
        assert.equal(
          selected.status,
          'succeeded',
          JSON.stringify(selected.data),
        );
        assert.equal(selected.reasonCode, null);
        assert.equal(
          selected.data.nodes.find((item) => item.nodeId === node.nodeId).value,
          '已分析事件',
        );
        assert.deepEqual(
          await session.getPage().evaluate(() => window.fixture),
          {
            opened: 1,
            picked: 1,
            submitted: 0,
            other: 0,
          },
        );
      }),
    );
  }
});

test('custom dropdown diagnostics distinguish no exact match, ambiguity, no display change and submit-like targets', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  for (const [route, code, attempts] of [
    ['missing', 'OPTION_NOT_FOUND', 0],
    ['ambiguous', 'OPTION_AMBIGUOUS', 0],
    ['ignored', 'OPTION_NOT_APPLIED', 1],
    ['rollback', 'OPTION_NOT_APPLIED', 1],
    ['submit', 'POLICY_DENIED', 0],
    ['dynamic-submit', 'POLICY_DENIED', 0],
  ]) {
    await t.test(route, async () =>
      fixture(manager, origin, route, async (session, snapshot) => {
        const node = snapshot.nodes.find(
          (item) => item.nodeId === 'testid_element-trigger',
        );
        const result = await choose(session, snapshot, node, '已分析事件');
        assert.equal(
          result.status,
          code === 'POLICY_DENIED' ? 'denied' : 'failed',
        );
        assert.equal(result.reasonCode, code);
        assert.equal(typeof result.data.reason, 'string');
        assert.equal(result.data.snapshot.pageId, snapshot.pageId);
        assert.notEqual(result.data.snapshot.snapshotId, snapshot.snapshotId);
        if (route === 'dynamic-submit') {
          assert.equal(
            await session
              .getPage()
              .evaluate(
                () =>
                  document.querySelectorAll('#layer button[form="filter"]')
                    .length,
              ),
            1,
            'the submit button was inserted as the pointer arrived',
          );
        }
        assert.notEqual(result.actionId, null, 'the opener already ran');
        assert.deepEqual(
          await session.getPage().evaluate(() => window.fixture),
          { opened: 1, picked: attempts, submitted: 0, other: 0 },
        );
      }),
    );
  }
});

test('Ant Select uses the visible snapshot trigger and the rendered row, not the hidden ARIA mirror', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  await fixture(manager, origin, 'ant', async (session, snapshot) => {
    const candidates = snapshot.nodes.filter(
      (item) =>
        item.role === 'combobox' && item.name === '任务状态' && item.visible,
    );
    assert.equal(
      candidates.length,
      2,
      'two same-name selectors require the pinned instance',
    );
    const node = candidates[0];
    assert.equal(node?.value, '待处理');
    const result = await choose(session, snapshot, node, '已处理');
    assert.equal(result.status, 'succeeded', JSON.stringify(result.data));
    assert.equal(
      result.data.nodes.find((item) => item.role === 'combobox' && item.visible)
        .value,
      '已处理',
    );
    assert.deepEqual(await session.getPage().evaluate(() => window.fixture), {
      opened: 1,
      picked: 1,
      hiddenOption: 0,
      other: 0,
    });
  });
});

test('a private Ant selected label is not copied into the visible wrapper snapshot', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  await fixture(manager, origin, 'ant-private', async (_session, snapshot) => {
    const privateWrapper = snapshot.nodes.find(
      (node) => node.role === 'combobox' && node.visible && node.sensitive,
    );
    assert.ok(privateWrapper);
    assert.equal(privateWrapper.value, '[redacted]');
    assert.equal(
      snapshot.nodes.find((node) => node.nodeId === 'testid_private-option')
        ?.text,
      '[redacted]',
    );
    assert.ok(!JSON.stringify(snapshot).includes(PRIVATE_LABEL));
  });
});

test('native select keeps Playwright value-or-label behavior', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  await fixture(manager, origin, 'native', async (session, snapshot) => {
    const native = (state) =>
      state.nodes.find((item) => item.nodeId === 'testid_native-trigger');
    const byValue = await choose(
      session,
      snapshot,
      native(snapshot),
      'done-id',
    );
    assert.equal(byValue.status, 'succeeded');
    assert.equal(native(byValue.data).value, '已处理');
    const byLabel = await choose(
      session,
      byValue.data,
      native(byValue.data),
      '待处理',
    );
    assert.equal(byLabel.status, 'succeeded');
    assert.equal(native(byLabel.data).value, '待处理');
  });
});
