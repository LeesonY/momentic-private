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

const ELEMENT_PLUS_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  .el-select { display: inline-block; width: 200px; margin-right: 16px; }
  .el-select__wrapper { display: flex; align-items: center; position: relative; min-height: 32px; padding: 4px 12px; border: 1px solid #dcdfe6; cursor: pointer; }
  .el-select__selection { display: flex; flex: 1; align-items: center; position: relative; }
  .el-select__input-wrapper.is-hidden { position: absolute; opacity: 0; pointer-events: none; }
  .el-select__placeholder.is-transparent { color: #a8abb2; }
  .el-popper { position: absolute; z-index: 2005; background: #fff; border: 1px solid #e4e7ed; }
  .el-select-dropdown { min-width: 180px; }
  .el-select-dropdown__item { height: 32px; line-height: 32px; padding: 0 12px; list-style: none; cursor: pointer; }
  .el-select-dropdown__item.is-disabled { color: #c0c4cc; cursor: not-allowed; }
  .el-pagination { display: flex; align-items: center; margin-top: 24px; }
</style></head><body>
<main>
  <!-- 1. Standard Element Plus 2.5+ filter select with .is-transparent placeholder -->
  <div class="el-select" id="ep-filter">
    <div class="el-select__wrapper el-tooltip__trigger" tabindex="-1" data-testid="ep-filter-wrapper">
      <div class="el-select__selection">
        <div class="el-select__selected-item el-select__input-wrapper is-hidden">
          <input type="text" class="el-select__input" role="combobox" readonly aria-label="风险等级" aria-controls="el-id-1024-filter-list" aria-expanded="false" aria-haspopup="listbox">
        </div>
        <div class="el-select__selected-item el-select__placeholder is-transparent"><span>请选择</span></div>
      </div>
      <div class="el-select__suffix"><i class="el-icon el-select__caret"><svg viewBox="0 0 16 16" width="12" height="12"><path d="M4 6l4 4 4-4"></path></svg></i></div>
    </div>
  </div>

  <!-- 2. Element Plus multi-select (.is-multiple / .el-tag) that must stay unsupported -->
  <div class="el-select is-multiple" id="ep-multi">
    <div class="el-select__wrapper" tabindex="-1" data-testid="ep-multi-wrapper">
      <div class="el-select__selection is-near">
        <div class="el-select__selected-item el-tag"><span class="el-select__tags-text">标签一</span></div>
        <div class="el-select__selected-item el-select__input-wrapper">
          <input type="text" class="el-select__input" role="combobox" aria-label="资产标签" aria-controls="el-id-1024-multi-list" aria-expanded="false">
        </div>
      </div>
    </div>
  </div>

  <!-- 3. Element Plus pagination .el-pagination__sizes ("10条/页" -> "20条/页") -->
  <div class="el-pagination">
    <span class="el-pagination__sizes">
      <div class="el-select" id="ep-pager-select">
        <div class="el-select__wrapper el-tooltip__trigger" tabindex="-1" data-testid="ep-pager-wrapper">
          <div class="el-select__selection">
            <div class="el-select__selected-item el-select__input-wrapper is-hidden">
              <input type="text" class="el-select__input" role="combobox" readonly aria-controls="el-id-1024-pager-list" aria-expanded="false" aria-haspopup="listbox">
            </div>
            <div class="el-select__selected-item el-select__placeholder"><span>10条/页</span></div>
          </div>
          <div class="el-select__suffix"><i class="el-icon el-select__caret"></i></div>
        </div>
      </div>
    </span>
  </div>
</main>

<!-- Pre-existing unrelated dropdown in body to prove aria-controls isolation -->
<div class="el-popper el-select__popper" style="top: 220px; left: 320px;">
  <div class="el-select-dropdown" id="decoy-dropdown">
    <ul class="el-select-dropdown__list">
      <li class="el-select-dropdown__item"><span>高危资产</span></li>
      <li class="el-select-dropdown__item"><span>20条/页</span></li>
    </ul>
  </div>
</div>

<!-- Teleported Element Plus popper root -->
<div id="el-popper-container-1024">
  <div class="el-popper is-pure is-light el-select__popper" id="ep-filter-popper" role="tooltip" aria-hidden="true" style="display: none; top: 48px; left: 8px;">
    <div class="el-select-dropdown">
      <div class="el-select-dropdown__wrap">
        <ul id="el-id-1024-filter-list" class="el-select-dropdown__list" role="listbox" aria-orientation="vertical">
          <li class="el-select-dropdown__item" role="option"><span>全部资产</span></li>
          <li class="el-select-dropdown__item" role="option"><span>高危资产</span></li>
          <li class="el-select-dropdown__item is-disabled" role="option" aria-disabled="true"><span>归档资产</span></li>
        </ul>
      </div>
    </div>
  </div>

  <div class="el-popper is-pure is-light el-select__popper" id="ep-multi-popper" role="tooltip" aria-hidden="true" style="display: none; top: 48px; left: 230px;">
    <div class="el-select-dropdown is-multiple">
      <ul id="el-id-1024-multi-list" class="el-select-dropdown__list" role="listbox" aria-multiselectable="true">
        <li class="el-select-dropdown__item" role="option"><span>标签二</span></li>
      </ul>
    </div>
  </div>

  <div class="el-popper is-pure is-light el-select__popper" id="ep-pager-popper" role="tooltip" aria-hidden="true" style="display: none; top: 120px; left: 8px;">
    <div class="el-select-dropdown">
      <div class="el-select-dropdown__wrap">
        <ul id="el-id-1024-pager-list" class="el-select-dropdown__list" role="listbox" aria-orientation="vertical">
          <li class="el-select-dropdown__item is-selected" role="option" aria-selected="true"><span>10条/页</span></li>
          <li class="el-select-dropdown__item" role="option" aria-selected="false"><span>20条/页</span></li>
          <li class="el-select-dropdown__item" role="option" aria-selected="false"><span>50条/页</span></li>
        </ul>
      </div>
    </div>
  </div>
</div>

<script>
  window.epFixture = { filterOpened: 0, filterPicked: 0, pagerOpened: 0, pagerPicked: 0, multiClicked: 0, decoyClicked: 0 };
  document.getElementById('decoy-dropdown').addEventListener('click', () => { window.epFixture.decoyClicked++; });
  document.getElementById('ep-multi').addEventListener('click', () => { window.epFixture.multiClicked++; });

  function bindElementPlusSelect(selectId, popperId, openKey, pickKey) {
    const root = document.getElementById(selectId);
    const wrapper = root.querySelector('.el-select__wrapper');
    const input = root.querySelector('input.el-select__input');
    const display = root.querySelector('.el-select__placeholder');
    const popper = document.getElementById(popperId);
    wrapper.addEventListener('click', () => {
      const nextOpen = popper.style.display === 'none';
      if (nextOpen) window.epFixture[openKey]++;
      popper.style.display = nextOpen ? 'block' : 'none';
      popper.setAttribute('aria-hidden', nextOpen ? 'false' : 'true');
      input.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
      wrapper.classList.toggle('is-focused', nextOpen);
    });
    popper.addEventListener('click', (event) => {
      const item = event.target.closest('.el-select-dropdown__item');
      if (!item || item.classList.contains('is-disabled')) return;
      window.epFixture[pickKey]++;
      const label = item.innerText.trim();
      display.classList.remove('is-transparent');
      display.innerHTML = '<span>' + label + '</span>';
      popper.style.display = 'none';
      popper.setAttribute('aria-hidden', 'true');
      input.setAttribute('aria-expanded', 'false');
    });
  }

  bindElementPlusSelect('ep-filter', 'ep-filter-popper', 'filterOpened', 'filterPicked');
  bindElementPlusSelect('ep-pager-select', 'ep-pager-popper', 'pagerOpened', 'pagerPicked');
</script></body></html>`;

// Element Plus marks a multiple select only on its dropdown until a tag is
// chosen. One select links that dropdown (aria-controls), one does not.
const ELEMENT_PLUS_EMPTY_MULTI_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  .el-select { display: inline-block; width: 200px; margin-right: 16px; }
  .el-select__wrapper { display: flex; align-items: center; position: relative; min-height: 32px; padding: 4px 12px; border: 1px solid #dcdfe6; cursor: pointer; }
  .el-select__selection { display: flex; flex: 1; align-items: center; position: relative; }
  .el-select__input-wrapper.is-hidden { position: absolute; opacity: 0; pointer-events: none; }
  .el-popper { position: absolute; z-index: 2005; background: #fff; border: 1px solid #e4e7ed; }
  .el-select-dropdown { min-width: 180px; }
  .el-select-dropdown__item { height: 32px; line-height: 32px; padding: 0 12px; list-style: none; cursor: pointer; }
</style></head><body>
<main>
  <div class="el-select" id="ep-linked-multi">
    <div class="el-select__wrapper" tabindex="-1" data-testid="ep-linked-multi-wrapper">
      <div class="el-select__selection">
        <div class="el-select__selected-item el-select__input-wrapper is-hidden">
          <input type="text" class="el-select__input" role="combobox" readonly aria-label="资产分组" aria-controls="el-id-2048-linked-list" aria-expanded="false" aria-haspopup="listbox">
        </div>
        <div class="el-select__selected-item el-select__placeholder is-transparent"><span>请选择分组</span></div>
      </div>
    </div>
  </div>
  <div class="el-select" id="ep-loose-multi">
    <div class="el-select__wrapper" tabindex="-1" data-testid="ep-loose-multi-wrapper">
      <div class="el-select__selection">
        <div class="el-select__selected-item el-select__input-wrapper is-hidden">
          <input type="text" class="el-select__input" role="combobox" readonly aria-label="负责人" aria-expanded="false" aria-haspopup="listbox">
        </div>
        <div class="el-select__selected-item el-select__placeholder is-transparent"><span>请选择负责人</span></div>
      </div>
    </div>
  </div>
</main>
<div class="el-popper is-pure is-light el-select__popper" id="ep-linked-popper" role="tooltip" aria-hidden="true" style="display: none; top: 48px; left: 8px;">
  <div class="el-select-dropdown is-multiple">
    <ul id="el-id-2048-linked-list" class="el-select-dropdown__list" role="listbox">
      <li class="el-select-dropdown__item" role="option"><span>分组一</span></li>
    </ul>
  </div>
</div>
<div class="el-popper is-pure is-light el-select__popper" id="ep-loose-popper" role="tooltip" aria-hidden="true" style="display: none; top: 48px; left: 230px;">
  <div class="el-select-dropdown is-multiple">
    <ul class="el-select-dropdown__list" role="listbox">
      <li class="el-select-dropdown__item" role="option"><span>张三</span></li>
    </ul>
  </div>
</div>
<script>
  window.epMulti = { linkedOpened: 0, looseOpened: 0, looseEscaped: 0, picked: 0 };
  function bind(selectId, popperId, openKey) {
    const root = document.getElementById(selectId);
    const wrapper = root.querySelector('.el-select__wrapper');
    const input = root.querySelector('input.el-select__input');
    const popper = document.getElementById(popperId);
    const close = () => {
      popper.style.display = 'none';
      popper.setAttribute('aria-hidden', 'true');
      input.setAttribute('aria-expanded', 'false');
    };
    wrapper.addEventListener('click', () => {
      window.epMulti[openKey]++;
      popper.style.display = 'block';
      popper.setAttribute('aria-hidden', 'false');
      input.setAttribute('aria-expanded', 'true');
      input.focus();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      event.preventDefault();
      if (openKey === 'looseOpened') window.epMulti.looseEscaped++;
      close();
    });
    popper.addEventListener('click', () => { window.epMulti.picked++; });
  }
  bind('ep-linked-multi', 'ep-linked-popper', 'linkedOpened');
  bind('ep-loose-multi', 'ep-loose-popper', 'looseOpened');
</script></body></html>`;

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
    ['/element-plus', ELEMENT_PLUS_PAGE],
    ['/element-plus-empty-multi', ELEMENT_PLUS_EMPTY_MULTI_PAGE],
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

test('Element Plus .el-select__wrapper + aria-controls teleported dropdown selects filter and pagination options while rejecting disabled/multiselect', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  await fixture(manager, origin, 'element-plus', async (session, snapshot) => {
    const filterNode = snapshot.nodes.find(
      (item) => item.nodeId === 'testid_ep-filter-wrapper',
    );
    assert.ok(filterNode);
    assert.equal(filterNode.role, 'combobox');
    assert.equal(filterNode.placeholder, '请选择');
    assert.equal(
      filterNode.value,
      '',
      '.is-transparent placeholder is not reported as a selected value',
    );

    // 1. Multi-select Element Plus wrapper is safely skipped without clicking.
    const multiNode = snapshot.nodes.find(
      (item) => item.nodeId === 'testid_ep-multi-wrapper',
    );
    assert.ok(multiNode);
    const multiRes = await choose(session, snapshot, multiNode, '标签二');
    assert.equal(multiRes.status, 'failed');
    assert.equal(multiRes.reasonCode, 'SELECT_TARGET_UNSUPPORTED');

    // 2. Single-select filter chooses "高危资产" from teleported #el-id-1024-filter-list.
    const filterAfterMulti = multiRes.data.snapshot.nodes.find(
      (item) => item.nodeId === 'testid_ep-filter-wrapper',
    );
    const pickedFilter = await choose(
      session,
      multiRes.data.snapshot,
      filterAfterMulti,
      '高危资产',
    );
    assert.equal(
      pickedFilter.status,
      'succeeded',
      JSON.stringify(pickedFilter.data),
    );
    assert.equal(
      pickedFilter.data.nodes.find(
        (item) => item.nodeId === 'testid_ep-filter-wrapper',
      )?.value,
      '高危资产',
    );

    // 3. Pagination .el-pagination__sizes chooses "20条/页".
    const pagerNode = pickedFilter.data.nodes.find(
      (item) => item.nodeId === 'testid_ep-pager-wrapper',
    );
    assert.equal(pagerNode?.value, '10条/页');
    const pickedPager = await choose(
      session,
      pickedFilter.data,
      pagerNode,
      '20条/页',
    );
    assert.equal(
      pickedPager.status,
      'succeeded',
      JSON.stringify(pickedPager.data),
    );
    assert.equal(
      pickedPager.data.nodes.find(
        (item) => item.nodeId === 'testid_ep-pager-wrapper',
      )?.value,
      '20条/页',
    );

    // 4. Disabled option (.is-disabled) fails with TARGET_DISABLED without applying.
    const filterBeforeDisabled = pickedPager.data.nodes.find(
      (item) => item.nodeId === 'testid_ep-filter-wrapper',
    );
    const disabledRes = await choose(
      session,
      pickedPager.data,
      filterBeforeDisabled,
      '归档资产',
    );
    assert.equal(disabledRes.status, 'failed');
    assert.equal(disabledRes.reasonCode, 'TARGET_DISABLED');

    assert.deepEqual(await session.getPage().evaluate(() => window.epFixture), {
      filterOpened: 2,
      filterPicked: 1,
      pagerOpened: 1,
      pagerPicked: 1,
      multiClicked: 0,
      decoyClicked: 0,
    });
  });
});

test('Element Plus multiple select without tags: refused before opening when linked, closed again when only opening reveals it', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  await fixture(
    manager,
    origin,
    'element-plus-empty-multi',
    async (session, snapshot) => {
      const linked = snapshot.nodes.find(
        (item) => item.nodeId === 'testid_ep-linked-multi-wrapper',
      );
      const linkedRes = await choose(session, snapshot, linked, '分组一');
      assert.equal(linkedRes.status, 'failed');
      assert.equal(linkedRes.reasonCode, 'SELECT_TARGET_UNSUPPORTED');

      const after = linkedRes.data.snapshot ?? linkedRes.data;
      const loose = after.nodes.find(
        (item) => item.nodeId === 'testid_ep-loose-multi-wrapper',
      );
      const looseRes = await choose(session, after, loose, '张三');
      assert.equal(looseRes.status, 'failed');
      assert.equal(looseRes.reasonCode, 'SELECT_TARGET_UNSUPPORTED');

      assert.deepEqual(
        await session.getPage().evaluate(() => ({
          ...window.epMulti,
          looseOpen:
            document.getElementById('ep-loose-popper').style.display !== 'none',
        })),
        {
          linkedOpened: 0,
          looseOpened: 1,
          looseEscaped: 1,
          picked: 0,
          looseOpen: false,
        },
      );
    },
  );
});
