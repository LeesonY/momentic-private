/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const FIXTURE_HTML_URL = new URL(
  '../../test-fixture/public/fix-16-element-plus.html',
  import.meta.url,
);
const FIXTURE_CSS_URL = new URL(
  '../../test-fixture/public/style.css',
  import.meta.url,
);

const DECOY_ISOLATION_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  .el-select { display: inline-block; position: relative; width: 220px; }
  .select-trigger { position: relative; display: block; width: 100%; }
  .el-input { position: relative; display: inline-flex; width: 100%; }
  .el-input__wrapper { position: relative; display: inline-flex; width: 100%; border: 1px solid #dcdfe6; padding: 2px 10px; }
  .el-input__inner { width: 100%; height: 28px; border: none; outline: none; }
  .el-input__suffix { position: absolute; inset: 0; display: flex; justify-content: flex-end; align-items: center; z-index: 2; }
  .el-popper { position: fixed; z-index: 2040; background: #fff; border: 1px solid #e4e7ed; }
  .el-select-dropdown { min-width: 180px; }
  .el-select-dropdown__item { height: 32px; line-height: 32px; padding: 0 12px; list-style: none; cursor: pointer; }
</style></head><body>
  <div class="el-select" id="target-select">
    <div class="select-trigger el-tooltip__trigger" data-testid="ep24-decoy-target">
      <div class="el-input el-input--suffix">
        <div class="el-input__wrapper">
          <input class="el-input__inner" type="text" readonly placeholder="请选择" value="">
          <span class="el-input__suffix"><i></i></span>
        </div>
      </div>
    </div>
  </div>
  <!-- Pre-existing visible unrelated dropdown containing the same label -->
  <div class="el-popper el-select__popper" style="top: 220px; left: 320px;" role="tooltip">
    <div class="el-select-dropdown" id="preexisting-decoy">
      <ul class="el-select-dropdown__list">
        <li class="el-select-dropdown__item"><span>Agent</span></li>
      </ul>
    </div>
  </div>
  <!-- Unlinked teleported dropdown for target-select -->
  <div class="el-popper el-select__popper" id="real-popper" role="tooltip" aria-hidden="true" style="display: none; top: 48px; left: 8px;">
    <div class="el-select-dropdown">
      <ul class="el-select-dropdown__list">
        <li class="el-select-dropdown__item"><span>Agent</span></li>
        <li class="el-select-dropdown__item"><span>Workflow</span></li>
      </ul>
    </div>
  </div>
  <script>
    window.decoyState = { opened: 0, picked: 0, decoyClicked: 0 };
    const trigger = document.querySelector('[data-testid="ep24-decoy-target"]');
    const input = trigger.querySelector('input.el-input__inner');
    const wrap = trigger.querySelector('.el-input');
    const popper = document.getElementById('real-popper');
    document.getElementById('preexisting-decoy').addEventListener('click', () => {
      window.decoyState.decoyClicked++;
    });
    trigger.addEventListener('click', () => {
      window.decoyState.opened++;
      wrap.classList.add('is-focus');
      popper.style.display = 'block';
      popper.setAttribute('aria-hidden', 'false');
    });
    popper.addEventListener('click', (event) => {
      const item = event.target.closest('.el-select-dropdown__item');
      if (!item) return;
      window.decoyState.picked++;
      input.value = item.innerText.trim();
      wrap.classList.remove('is-focus');
      popper.style.display = 'none';
      popper.setAttribute('aria-hidden', 'true');
    });
  </script>
</body></html>`;

const READONLY_INPUTS_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body>
  <main>
    <label for="ro">只读编号</label><input id="ro" readonly value="LQ-001">
    <label for="dis">禁用备注</label><input id="dis" disabled value="">
    <label for="ok">备注</label><input id="ok" value="">
  </main>
</body></html>`;

async function host(t) {
  const [fixtureHtml, fixtureCss] = await Promise.all([
    readFile(FIXTURE_HTML_URL, 'utf8'),
    readFile(FIXTURE_CSS_URL, 'utf8').catch(() => ''),
  ]);
  const server = createServer((req, res) => {
    if (req.url === '/fix-16-element-plus.html') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(fixtureHtml);
      return;
    }
    if (req.url === '/style.css') {
      res
        .writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
        .end(fixtureCss);
      return;
    }
    if (req.url === '/readonly-inputs') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(READONLY_INPUTS_PAGE);
      return;
    }
    if (req.url === '/decoy-isolation') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(DECOY_ISOLATION_PAGE);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function withSession(manager, origin, path, run) {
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
      args: { url: `${origin}${path}` },
    });
    assert.equal(navigated.status, 'succeeded');
    await run(session, navigated.data);
  } finally {
    await session.close();
  }
}

function targetOf(snapshot, node) {
  assert.ok(
    node?.visible && node.enabled,
    `expected visible+enabled node, got ${JSON.stringify(node)}`,
  );
  return {
    pageId: snapshot.pageId,
    frameId: node.frameId,
    snapshotId: snapshot.snapshotId,
    nodeId: node.nodeId,
  };
}

function clickNode(session, snapshot, node) {
  return session.executeTool({
    name: 'click',
    args: { target: targetOf(snapshot, node) },
  });
}

function selectOption(session, snapshot, node, value) {
  return session.executeTool({
    name: 'select_option',
    args: { value, target: targetOf(snapshot, node) },
  });
}

test('FIX-16 snapshot promotes Element Plus 2.0-2.4 selects and el-cascader to combobox while suppressing obscured readonly inputs', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-16-element-plus.html',
    async (session, snapshot) => {
      const byId = (id) => snapshot.nodes.find((n) => n.nodeId === id);

      // 1. All Element Plus 2.0-2.4 triggers are promoted to combobox with accurate placeholder/value.
      const taskType = byId('testid_ep24-task-type-trigger');
      assert.equal(taskType?.role, 'combobox');
      assert.equal(taskType?.placeholder, '请选择');
      assert.equal(taskType?.value, '');
      assert.equal(taskType?.visible, true);
      assert.equal(taskType?.enabled, true);

      const envSelect = snapshot.nodes.find(
        (n) =>
          n.role === 'combobox' &&
          n.name === '请选择' &&
          n.placeholder === '请选择' &&
          n.nodeId !== taskType.nodeId &&
          n.visible,
      );
      assert.ok(
        envSelect,
        'nameless 114-style "请选择" el-select is promoted to combobox',
      );
      assert.equal(envSelect.value, '');

      const priority = byId('testid_ep24-priority-trigger');
      assert.equal(priority?.role, 'combobox');
      assert.equal(priority?.placeholder, '请选择优先级');
      assert.equal(priority?.value, '');

      const pager = byId('testid_ep24-pager-trigger');
      assert.equal(pager?.role, 'combobox');
      assert.equal(pager?.value, '10条/页');

      const cascader = byId('testid_ep24-cascader-trigger');
      assert.equal(cascader?.role, 'combobox');
      assert.equal(cascader?.placeholder, '请选择业务分类');
      assert.equal(cascader?.value, '');

      // 2. Obscured inner readonly <input class="el-input__inner"> elements are suppressed.
      const leakedInputs = snapshot.nodes.filter(
        (n) =>
          n.visible &&
          (n.role === 'text' || n.role === 'textbox') &&
          ['请选择', '请选择优先级', '请选择业务分类', '请选择标签'].includes(
            n.placeholder ?? '',
          ),
      );
      assert.deepEqual(
        leakedInputs,
        [],
        'inner readonly el-input__inner controls must not appear as clickable textboxes',
      );

      // 3. Prove the fixture genuinely overlays .el-input__suffix over the center of input.el-input__inner.
      const obscured = await session.getPage().evaluate(() => {
        const check = (inputId) => {
          const input = document.getElementById(inputId);
          const rect = input.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          return Boolean(
            hit && hit !== input && hit.closest('.el-input__suffix'),
          );
        };
        return {
          taskType: check('ep24-task-type-input'),
          env: check('ep24-env-input'),
          priority: check('ep24-priority-input'),
          cascader: check('ep24-cascader-input'),
        };
      });
      assert.deepEqual(obscured, {
        taskType: true,
        env: true,
        priority: true,
        cascader: true,
      });

      // 4. Ordinary non-dropdown tooltip remains a regular tooltip node.
      const plainTooltip = snapshot.nodes.find(
        (n) => n.role === 'tooltip' && n.text === '普通提示信息',
      );
      assert.ok(plainTooltip?.visible, 'ordinary tooltip is still preserved');
    },
  );
});

test('FIX-16 select_option works on Element Plus 2.0-2.4 single-select, direct .el-input, and pagination sizes while rejecting disabled/multiselect', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-16-element-plus.html',
    async (session, initial) => {
      let snap = initial;

      // 1. Single-select with aria-describedby ("请选择" -> "Agent")
      const taskNode = snap.nodes.find(
        (n) => n.nodeId === 'testid_ep24-task-type-trigger',
      );
      const taskRes = await selectOption(session, snap, taskNode, 'Agent');
      assert.equal(taskRes.status, 'succeeded', JSON.stringify(taskRes.data));
      snap = taskRes.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-task-type-trigger')
          ?.value,
        'Agent',
      );
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_task-type-result')?.text,
        '当前任务类型：Agent',
      );

      // 1b. Re-select on the same select right after a pick. Element Plus
      // keeps keyboard focus on the input (.el-input__wrapper.is-focus) while
      // the list is closed; that must not be read as "already open".
      const reselect = await selectOption(
        session,
        snap,
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-task-type-trigger'),
        'Workflow',
      );
      assert.equal(reselect.status, 'succeeded', JSON.stringify(reselect.data));
      snap = reselect.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-task-type-trigger')
          ?.value,
        'Workflow',
      );

      // 2. Unlinked 114-style "请选择" (no data-testid, no aria-describedby) -> "测试环境"
      const envNode = snap.nodes.find(
        (n) =>
          n.role === 'combobox' &&
          n.name === '请选择' &&
          n.placeholder === '请选择' &&
          n.visible,
      );
      assert.ok(envNode);
      const envRes = await selectOption(session, snap, envNode, '测试环境');
      assert.equal(envRes.status, 'succeeded', JSON.stringify(envRes.data));
      snap = envRes.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_env-result')?.text,
        '当前环境：测试环境',
      );

      // 3. Direct .el-select > .el-input without .select-trigger -> "P1 高优"
      const prioNode = snap.nodes.find(
        (n) => n.nodeId === 'testid_ep24-priority-trigger',
      );
      const prioRes = await selectOption(session, snap, prioNode, 'P1 高优');
      assert.equal(prioRes.status, 'succeeded', JSON.stringify(prioRes.data));
      snap = prioRes.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-priority-trigger')
          ?.value,
        'P1 高优',
      );

      // 4. Pagination .el-pagination__sizes ("10条/页" -> "20条/页")
      const pagerNode = snap.nodes.find(
        (n) => n.nodeId === 'testid_ep24-pager-trigger',
      );
      assert.equal(pagerNode?.value, '10条/页');
      const pagerRes = await selectOption(session, snap, pagerNode, '20条/页');
      assert.equal(pagerRes.status, 'succeeded', JSON.stringify(pagerRes.data));
      snap = pagerRes.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-pager-trigger')?.value,
        '20条/页',
      );
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_pager-result')?.text,
        '每页显示：20条/页',
      );

      // 5. Element Plus 2.0-2.4 multi-select is refused before clicking
      const multiNode = snap.nodes.find(
        (n) => n.nodeId === 'testid_ep24-multi-trigger',
      );
      const multiRes = await selectOption(session, snap, multiNode, '高危');
      assert.equal(multiRes.status, 'failed');
      assert.equal(multiRes.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
      snap = multiRes.data.snapshot;

      // 6. Disabled option returns TARGET_DISABLED and closes the list this
      //    call opened, so it does not stay over the fields below.
      const disabledRes = await selectOption(
        session,
        snap,
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-task-type-trigger'),
        '已归档类型',
      );
      assert.equal(disabledRes.status, 'failed');
      assert.equal(disabledRes.reasonCode, 'TARGET_DISABLED');
      assert.equal(
        await session
          .getPage()
          .evaluate(
            () => document.getElementById('el-id-2401-task').style.display,
          ),
        'none',
      );
      assert.ok(
        !disabledRes.data.snapshot.nodes.some(
          (n) => n.visible && n.role === 'option' && n.text === '已归档类型',
        ),
      );

      const counters = await session
        .getPage()
        .evaluate(() => window.ep24Fixture);
      assert.equal(counters.taskOpened, 3);
      assert.equal(counters.taskPicked, 2);
      assert.equal(counters.envPicked, 1);
      assert.equal(counters.priorityPicked, 1);
      assert.equal(counters.pagerPicked, 1);
      assert.equal(counters.multiClicked, 0);
    },
  );
});

test('FIX-16 clicking "请选择" never times out and exposes dropdown options individually instead of a folded tooltip', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-16-element-plus.html',
    async (session, initial) => {
      // 1. Direct click on "请选择" (with obscuring .el-input__suffix) succeeds immediately
      const taskNode = initial.nodes.find(
        (n) => n.nodeId === 'testid_ep24-task-type-trigger',
      );
      const started = Date.now();
      const opened = await clickNode(session, initial, taskNode);
      const elapsedMs = Date.now() - started;
      assert.equal(opened.status, 'succeeded', JSON.stringify(opened.data));
      assert.ok(elapsedMs < 5000, `clicking "请选择" took ${elapsedMs}ms`);

      const openSnap = opened.data;
      // No folded tooltip concatenating "AgentWorkflow"
      const foldedTooltips = openSnap.nodes.filter(
        (n) =>
          n.visible &&
          n.role === 'tooltip' &&
          (n.text.includes('Agent') || n.text.includes('Workflow')),
      );
      assert.deepEqual(
        foldedTooltips,
        [],
        'el-select__popper must not be collapsed into a tooltip node',
      );

      // Each dropdown item is individually visible as an option node
      const agentOpt = openSnap.nodes.find(
        (n) => n.visible && n.role === 'option' && n.text === 'Agent',
      );
      const workflowOpt = openSnap.nodes.find(
        (n) => n.visible && n.role === 'option' && n.text === 'Workflow',
      );
      const disabledOpt = openSnap.nodes.find(
        (n) => n.visible && n.role === 'option' && n.text === '已归档类型',
      );
      assert.ok(agentOpt?.enabled, 'Agent option is visible and enabled');
      assert.ok(workflowOpt?.enabled, 'Workflow option is visible and enabled');
      assert.ok(
        disabledOpt && !disabledOpt.enabled,
        'disabled option reports enabled=false',
      );

      // 2. Clicking the visible option node directly selects "Workflow"
      const clickedOpt = await clickNode(session, openSnap, workflowOpt);
      assert.equal(
        clickedOpt.status,
        'succeeded',
        JSON.stringify(clickedOpt.data),
      );
      assert.equal(
        clickedOpt.data.nodes.find(
          (n) => n.nodeId === 'testid_ep24-task-type-trigger',
        )?.value,
        'Workflow',
      );
      assert.equal(
        clickedOpt.data.nodes.find(
          (n) => n.nodeId === 'testid_task-type-result',
        )?.text,
        '当前任务类型：Workflow',
      );

      // 3. Direct click on nameless 114-style "请选择", then select_option on already-open combobox
      const envNode = clickedOpt.data.nodes.find(
        (n) =>
          n.role === 'combobox' &&
          n.name === '请选择' &&
          n.placeholder === '请选择' &&
          n.visible,
      );
      const envOpened = await clickNode(session, clickedOpt.data, envNode);
      assert.equal(
        envOpened.status,
        'succeeded',
        JSON.stringify(envOpened.data),
      );
      assert.ok(
        envOpened.data.nodes.some(
          (n) => n.visible && n.role === 'option' && n.text === '灰度环境',
        ),
      );
      const envAlreadyOpen = envOpened.data.nodes.find(
        (n) =>
          n.role === 'combobox' &&
          n.name === '请选择' &&
          n.placeholder === '请选择' &&
          n.visible,
      );
      const pickedOpen = await selectOption(
        session,
        envOpened.data,
        envAlreadyOpen,
        '灰度环境',
      );
      assert.equal(
        pickedOpen.status,
        'succeeded',
        JSON.stringify(pickedOpen.data),
      );
      assert.equal(
        pickedOpen.data.nodes.find((n) => n.nodeId === 'testid_env-result')
          ?.text,
        '当前环境：灰度环境',
      );
      assert.equal(
        await session.getPage().evaluate(() => window.ep24Fixture.envOpened),
        1,
        'already-open Element Plus 2.0-2.4 select is not toggled closed before picking',
      );
    },
  );
});

test('FIX-16 3-level el-cascader refuses select_option cleanly and supports step-by-step click to level 3 with echo verification', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-16-element-plus.html',
    async (session, initial) => {
      const cascaderNode = initial.nodes.find(
        (n) => n.nodeId === 'testid_ep24-cascader-trigger',
      );
      assert.ok(cascaderNode);

      // 1. Boundary check: select_option cleanly refuses el-cascader without clicking
      const refused = await selectOption(
        session,
        initial,
        cascaderNode,
        '安全运营',
      );
      assert.equal(refused.status, 'failed');
      assert.equal(refused.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
      assert.match(refused.data.reason, /el-cascader/);
      assert.equal(
        await session
          .getPage()
          .evaluate(() => window.ep24Fixture.cascaderOpened),
        0,
      );

      let snap = refused.data.snapshot;

      // 2. Click cascader trigger -> opens level 1 menu without timeout
      const openRes = await clickNode(
        session,
        snap,
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-cascader-trigger'),
      );
      assert.equal(openRes.status, 'succeeded', JSON.stringify(openRes.data));
      snap = openRes.data;

      // Cascader popper is NOT folded into a tooltip node
      assert.deepEqual(
        snap.nodes.filter(
          (n) =>
            n.visible &&
            n.role === 'tooltip' &&
            (n.text.includes('安全运营') || n.text.includes('平台能力')),
        ),
        [],
      );

      const level1 = snap.nodes.find(
        (n) => n.visible && n.role === 'menuitem' && n.text === '安全运营',
      );
      assert.ok(level1?.enabled, 'level 1 cascader node is visible');

      // 3. Click level 1 ("安全运营") -> reveals level 2 menu
      const l1Res = await clickNode(session, snap, level1);
      assert.equal(l1Res.status, 'succeeded', JSON.stringify(l1Res.data));
      snap = l1Res.data;
      const level2 = snap.nodes.find(
        (n) => n.visible && n.role === 'menuitem' && n.text === '威胁检测',
      );
      assert.ok(level2?.enabled, 'level 2 cascader node is visible');

      // 4. Click level 2 ("威胁检测") -> reveals level 3 menu (including disabled leaf check)
      const l2Res = await clickNode(session, snap, level2);
      assert.equal(l2Res.status, 'succeeded', JSON.stringify(l2Res.data));
      snap = l2Res.data;
      const level3 = snap.nodes.find(
        (n) => n.visible && n.role === 'menuitem' && n.text === '告警研判',
      );
      const disabledLeaf = snap.nodes.find(
        (n) => n.visible && n.role === 'menuitem' && n.text === '已下线场景',
      );
      assert.ok(level3?.enabled, 'level 3 cascader leaf is visible');
      assert.ok(
        disabledLeaf && !disabledLeaf.enabled,
        'disabled cascader leaf reports enabled=false',
      );

      // 5. Click level 3 ("告警研判") -> closes panel and echoes full 3-level path
      const l3Res = await clickNode(session, snap, level3);
      assert.equal(l3Res.status, 'succeeded', JSON.stringify(l3Res.data));
      snap = l3Res.data;
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_ep24-cascader-trigger')
          ?.value,
        '安全运营 / 威胁检测 / 告警研判',
      );
      assert.equal(
        snap.nodes.find((n) => n.nodeId === 'testid_cascader-result')?.text,
        '当前业务分类：安全运营 / 威胁检测 / 告警研判',
      );

      const counters = await session
        .getPage()
        .evaluate(() => window.ep24Fixture);
      assert.equal(counters.cascaderOpened, 1);
      assert.equal(counters.cascaderLevelClicks, 3);
      assert.equal(counters.cascaderPicked, 1);
    },
  );
});

test('unlinked Element Plus 2.0-2.4 select_option ignores a pre-existing visible decoy dropdown in body', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/decoy-isolation',
    async (session, initial) => {
      const trigger = initial.nodes.find(
        (n) => n.nodeId === 'testid_ep24-decoy-target',
      );
      const res = await selectOption(session, initial, trigger, 'Agent');
      assert.equal(res.status, 'succeeded', JSON.stringify(res.data));
      assert.equal(
        res.data.nodes.find((n) => n.nodeId === 'testid_ep24-decoy-target')
          ?.value,
        'Agent',
      );
      assert.deepEqual(
        await session.getPage().evaluate(() => window.decoyState),
        { opened: 1, picked: 1, decoyClicked: 0 },
      );
    },
  );
});

test('FIX-16 a failed select_option closes only the list it opened, so the field below stays clickable', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-16-element-plus.html',
    async (session, initial) => {
      const page = session.getPage();
      const taskId = 'testid_ep24-task-type-trigger';
      const envOf = (snapshot) =>
        snapshot.nodes.find(
          (n) =>
            n.role === 'combobox' &&
            n.placeholder === '请选择' &&
            n.nodeId !== taskId &&
            n.visible,
        );
      const envCovered = () =>
        page.evaluate(() => {
          const env = document.querySelector(
            '#ep24-env-select .select-trigger',
          );
          const rect = env.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          return Boolean(hit?.closest('#el-id-2401-task'));
        });

      // The open task list covers the select below it.
      const opened = await clickNode(
        session,
        initial,
        initial.nodes.find((n) => n.nodeId === taskId),
      );
      assert.equal(opened.status, 'succeeded');
      assert.equal(await envCovered(), true, 'fixture: the list covers env');
      const closed = await clickNode(
        session,
        opened.data,
        opened.data.nodes.find((n) => n.nodeId === taskId),
      );
      assert.equal(closed.status, 'succeeded');
      assert.equal(await envCovered(), false);

      // 1. A failed select_option closes the list it opened (Escape only).
      const missing = await selectOption(
        session,
        closed.data,
        closed.data.nodes.find((n) => n.nodeId === taskId),
        '不存在的类型',
      );
      assert.equal(missing.status, 'failed');
      assert.equal(missing.reasonCode, 'OPTION_NOT_FOUND');
      assert.equal(
        await page.evaluate(
          () => document.getElementById('el-id-2401-task').style.display,
        ),
        'none',
      );
      assert.equal(await envCovered(), false);

      // 2. The field below is clickable at once (no 15 s ACTION_TIMEOUT).
      const started = Date.now();
      const envOpened = await clickNode(
        session,
        missing.data.snapshot,
        envOf(missing.data.snapshot),
      );
      assert.equal(envOpened.status, 'succeeded', envOpened.reasonCode ?? '');
      assert.ok(Date.now() - started < 5000);

      // 3. A list that was open before the call stays open after a failure.
      const keptOpen = await selectOption(
        session,
        envOpened.data,
        envOf(envOpened.data),
        '不存在的环境',
      );
      assert.equal(keptOpen.reasonCode, 'OPTION_NOT_FOUND');
      assert.equal(
        await page.evaluate(
          () => document.getElementById('el-id-2401-env').style.display,
        ),
        'block',
      );
      const counters = await page.evaluate(() => window.ep24Fixture);
      assert.equal(counters.taskOpened, 2);
      assert.equal(counters.envOpened, 1);
      assert.equal(counters.taskPicked, 0);
      assert.equal(counters.envPicked, 0);
    },
  );
});

test('type_text on a read-only or disabled input fails at once with TARGET_DISABLED; an editable input still types', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/readonly-inputs',
    async (session, initial) => {
      const byLabel = (snapshot, name) =>
        snapshot.nodes.find((n) => n.role === 'text' && n.name === name);
      const type = (snapshot, node, text) =>
        session.executeTool({
          name: 'type_text',
          args: {
            text,
            target: {
              pageId: snapshot.pageId,
              frameId: node.frameId,
              snapshotId: snapshot.snapshotId,
              nodeId: node.nodeId,
            },
          },
        });
      for (const name of ['只读编号', '禁用备注']) {
        const node = byLabel(initial, name);
        assert.ok(node, name);
        const started = Date.now();
        const result = await type(initial, node, '新值');
        assert.equal(result.status, 'failed', name);
        assert.equal(result.reasonCode, 'TARGET_DISABLED', name);
        assert.ok(Date.now() - started < 5000, `${name} failed fast`);
      }
      assert.deepEqual(
        await session
          .getPage()
          .evaluate(() =>
            ['ro', 'dis', 'ok'].map((id) => document.getElementById(id).value),
          ),
        ['LQ-001', '', ''],
      );
      const typed = await type(initial, byLabel(initial, '备注'), '可编辑');
      assert.equal(typed.status, 'succeeded', typed.reasonCode ?? '');
      assert.equal(
        await session
          .getPage()
          .evaluate(() => document.getElementById('ok').value),
        '可编辑',
      );
    },
  );
});
