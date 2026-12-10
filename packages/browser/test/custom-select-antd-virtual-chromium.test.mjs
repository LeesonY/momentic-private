/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const FIXTURE_HTML_URL = new URL(
  '../../test-fixture/public/fix-17-custom-selects.html',
  import.meta.url,
);
const FIXTURE_CSS_URL = new URL(
  '../../test-fixture/public/style.css',
  import.meta.url,
);

async function host(t) {
  const [fixtureHtml, fixtureCss] = await Promise.all([
    readFile(FIXTURE_HTML_URL, 'utf8'),
    readFile(FIXTURE_CSS_URL, 'utf8').catch(() => ''),
  ]);
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/fix-17-custom-selects.html') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(fixtureHtml);
      return;
    }
    if (pathname === '/style.css') {
      res
        .writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
        .end(fixtureCss);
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

function selectOption(session, snapshot, node, value) {
  return session.executeTool({
    name: 'select_option',
    args: { value, target: targetOf(snapshot, node) },
  });
}

function byId(snapshot, nodeId) {
  return snapshot.nodes.find((n) => n.nodeId === nodeId);
}

test('FIX-17 Scenario 1: AntD body portal without aria-controls isolates hidden/decoy portals, handles 150ms fade-in, disabled Escape cleanup, and standalone option pre-refusal', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-17-custom-selects.html',
    async (session, initial) => {
      let snap = initial;

      // Snapshot identifies AntD, <el-select-v2>, readonly Element with .el-tag badge, and ARIA button triggers
      assert.equal(byId(snap, 'testid_antd-portal-trigger')?.role, 'combobox');
      assert.equal(
        byId(snap, 'testid_antd-portal-trigger')?.value,
        '工作流名称',
      );
      assert.equal(byId(snap, 'testid_antd-virtual-trigger')?.role, 'combobox');
      assert.equal(
        byId(snap, 'testid_antd-virtual-trigger')?.placeholder,
        '请选择告警规则',
      );
      assert.equal(byId(snap, 'testid_antd-pager-trigger')?.role, 'combobox');
      assert.equal(byId(snap, 'testid_antd-pager-trigger')?.value, '10 条/页');
      assert.equal(byId(snap, 'testid_ep-v2-trigger')?.role, 'combobox');
      assert.equal(
        byId(snap, 'testid_ep-v2-trigger')?.placeholder,
        '请选择资产分组',
      );
      assert.equal(
        byId(snap, 'testid_el-readonly-tag-trigger')?.role,
        'combobox',
      );
      assert.equal(
        byId(snap, 'testid_el-readonly-tag-trigger')?.value,
        '资产 IP',
      );
      assert.equal(byId(snap, 'testid_aria-lazy-trigger')?.role, 'button');

      // Standalone already-visible option (inside the visible decoy) is refused pre-dispatch without advancing stateVersion
      const decoyOption = snap.nodes.find(
        (n) => n.visible && n.role === 'option' && n.text === '资产IP',
      );
      assert.ok(
        decoyOption,
        'visible AntD option in decoy is recognized as role="option" in snapshot',
      );
      const refusedOpt = await selectOption(
        session,
        snap,
        decoyOption,
        '资产IP',
      );
      assert.equal(refusedOpt.status, 'failed');
      assert.equal(refusedOpt.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
      assert.match(refusedOpt.data.reason, /click/);
      assert.equal(refusedOpt.data.snapshot.stateVersion, snap.stateVersion);

      // Select "资产IP" on AntD body portal (no aria-controls, 150ms fade-in, 3 hidden portals + 1 visible decoy)
      const picked1 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-portal-trigger'),
        '资产IP',
      );
      assert.equal(picked1.status, 'succeeded', JSON.stringify(picked1.data));
      snap = picked1.data;
      assert.equal(byId(snap, 'testid_antd-portal-trigger')?.value, '资产IP');
      assert.equal(
        byId(snap, 'testid_antd-portal-result')?.text,
        '当前查询字段：资产IP',
      );

      // Select "启用状态"
      const picked2 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-portal-trigger'),
        '启用状态',
      );
      assert.equal(picked2.status, 'succeeded', JSON.stringify(picked2.data));
      snap = picked2.data;
      assert.equal(byId(snap, 'testid_antd-portal-trigger')?.value, '启用状态');

      // Disabled option returns TARGET_DISABLED and dismisses the opened portal via Escape
      const disabledRes = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-portal-trigger'),
        '已下线字段',
      );
      assert.equal(disabledRes.status, 'failed');
      assert.equal(disabledRes.reasonCode, 'TARGET_DISABLED');

      const state = await session.getPage().evaluate(() => ({
        ...window.customSelectFixture,
        portalHidden: document
          .getElementById('antd-portal-dropdown')
          .classList.contains('ant-select-dropdown-hidden'),
      }));
      assert.equal(state.antdPortalOpened, 3);
      assert.equal(state.antdPortalPicked, 2);
      assert.equal(state.antdPortalEscaped, 1);
      assert.equal(state.decoyClicked, 0);
      assert.equal(state.portalHidden, true);
    },
  );
});

test('FIX-17 Scenarios 2 & 4: AntD .rc-virtual-list-holder (80 items) and Element Plus <el-select-v2> .el-vl__window (60 items) virtual scrolling, disabled handling, and Escape cleanup', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-17-custom-selects.html',
    async (session, initial) => {
      let snap = initial;

      // Scenario 2: AntD virtual list - item #055 is NOT in initial 8-item DOM window
      const pickVirtual = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-virtual-trigger'),
        '告警规则-055',
      );
      assert.equal(
        pickVirtual.status,
        'succeeded',
        JSON.stringify(pickVirtual.data),
      );
      snap = pickVirtual.data;
      assert.equal(
        byId(snap, 'testid_antd-virtual-trigger')?.value,
        '告警规则-055',
      );
      assert.equal(
        byId(snap, 'testid_antd-virtual-result')?.text,
        '当前告警规则：告警规则-055',
      );

      // Verify virtual window genuinely kept DOM capped at 8 rows
      assert.equal(
        await session
          .getPage()
          .evaluate(
            () =>
              document.querySelectorAll(
                '#antd-virtual-window .ant-select-item-option',
              ).length,
          ),
        8,
      );

      // Disabled virtual item #060 -> TARGET_DISABLED + Escape cleanup
      const disabledVirtual = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-virtual-trigger'),
        '告警规则-060',
      );
      assert.equal(disabledVirtual.status, 'failed');
      assert.equal(disabledVirtual.reasonCode, 'TARGET_DISABLED');
      snap = disabledVirtual.data.snapshot;

      // Non-existent virtual item -> OPTION_NOT_FOUND + Escape cleanup
      const missingVirtual = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-virtual-trigger'),
        '不存在的告警规则',
      );
      assert.equal(missingVirtual.status, 'failed');
      assert.equal(missingVirtual.reasonCode, 'OPTION_NOT_FOUND');
      snap = missingVirtual.data.snapshot;

      // Scenario 4: Element Plus <el-select-v2> virtual list (60 items, 8 rendered) -> pick #45
      const pickV2 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_ep-v2-trigger'),
        '资产分组-45',
      );
      assert.equal(pickV2.status, 'succeeded', JSON.stringify(pickV2.data));
      snap = pickV2.data;
      assert.equal(byId(snap, 'testid_ep-v2-trigger')?.value, '资产分组-45');
      assert.equal(
        byId(snap, 'testid_ep-v2-result')?.text,
        '当前资产分组：资产分组-45',
      );
      assert.equal(
        await session
          .getPage()
          .evaluate(
            () =>
              document.querySelectorAll(
                '#ep-v2-items .el-select-dropdown__option-item',
              ).length,
          ),
        8,
      );

      // Disabled <el-select-v2> item #50 -> TARGET_DISABLED + Escape cleanup
      const disabledV2 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_ep-v2-trigger'),
        '资产分组-50',
      );
      assert.equal(disabledV2.status, 'failed');
      assert.equal(disabledV2.reasonCode, 'TARGET_DISABLED');

      const state = await session.getPage().evaluate(() => ({
        ...window.customSelectFixture,
        antdVirtualHidden: document
          .getElementById('antd-virtual-dropdown')
          .classList.contains('ant-select-dropdown-hidden'),
        epV2Hidden:
          document.getElementById('ep-v2-popper').style.display === 'none',
      }));
      assert.equal(state.antdVirtualPicked, 1);
      assert.ok(state.antdVirtualScrollEvents >= 5);
      assert.equal(state.antdVirtualEscaped, 2);
      assert.equal(state.antdVirtualHidden, true);
      assert.equal(state.epV2Picked, 1);
      assert.ok(state.epV2ScrollEvents >= 4);
      assert.equal(state.epV2Escaped, 1);
      assert.equal(state.epV2Hidden, true);
    },
  );
});

test('FIX-17 Scenario 3: AntD pagination size changer supports spacing canonicalization ("20条/页" and "200 条/页") with history.replaceState URL query sync', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-17-custom-selects.html',
    async (session, initial) => {
      let snap = initial;

      // Pass "20条/页" (no space) to match "20 条/页" while history.replaceState updates ?pageSize=20
      const pick20 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-pager-trigger'),
        '20条/页',
      );
      assert.equal(pick20.status, 'succeeded', JSON.stringify(pick20.data));
      snap = pick20.data;
      assert.equal(byId(snap, 'testid_antd-pager-trigger')?.value, '20 条/页');
      assert.equal(
        byId(snap, 'testid_antd-pager-result')?.text,
        '当前分页：20 条/页 (pageSize=20)',
      );
      assert.match(session.getPage().url(), /\?pageSize=20$/);

      // Pass exact "200 条/页" (with space) -> updates ?pageSize=200
      const pick200 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-pager-trigger'),
        '200 条/页',
      );
      assert.equal(pick200.status, 'succeeded', JSON.stringify(pick200.data));
      snap = pick200.data;
      assert.equal(byId(snap, 'testid_antd-pager-trigger')?.value, '200 条/页');
      assert.equal(
        byId(snap, 'testid_antd-pager-result')?.text,
        '当前分页：200 条/页 (pageSize=200)',
      );
      assert.match(session.getPage().url(), /\?pageSize=200$/);

      const counts = await session
        .getPage()
        .evaluate(() => window.customSelectFixture);
      assert.equal(counts.antdPagerOpened, 2);
      assert.equal(counts.antdPagerPicked, 2);
    },
  );
});

test('FIX-17 Scenarios 5 & 6: readonly Element + single .el-tag badge, mousedown pick, lazy aria-haspopup="listbox", and negative contracts (multiple / rollback / nested submit)', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-17-custom-selects.html',
    async (session, initial) => {
      let snap = initial;

      // 5a. Readonly Element input + single .el-tag badge ("资产 IP" -> "工作流名称" -> "资产IP" canonicalized back to "资产 IP")
      const pickTag1 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_el-readonly-tag-trigger'),
        '工作流名称',
      );
      assert.equal(pickTag1.status, 'succeeded', JSON.stringify(pickTag1.data));
      snap = pickTag1.data;
      assert.equal(
        byId(snap, 'testid_el-readonly-tag-trigger')?.value,
        '工作流名称',
      );

      const pickTag2 = await selectOption(
        session,
        snap,
        byId(snap, 'testid_el-readonly-tag-trigger'),
        '资产IP',
      );
      assert.equal(pickTag2.status, 'succeeded', JSON.stringify(pickTag2.data));
      snap = pickTag2.data;
      assert.equal(
        byId(snap, 'testid_el-readonly-tag-trigger')?.value,
        '资产 IP',
      );
      assert.equal(
        byId(snap, 'testid_el-readonly-tag-result')?.text,
        '当前检索维度：资产 IP',
      );

      // 5b. mousedown immediate-pick AntD select
      const pickMouseDown = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-mousedown-trigger'),
        '钉钉告警',
      );
      assert.equal(
        pickMouseDown.status,
        'succeeded',
        JSON.stringify(pickMouseDown.data),
      );
      snap = pickMouseDown.data;
      assert.equal(
        byId(snap, 'testid_antd-mousedown-trigger')?.value,
        '钉钉告警',
      );
      assert.equal(
        byId(snap, 'testid_antd-mousedown-result')?.text,
        '当前通知渠道：钉钉告警',
      );

      // 5c. Lazy-mounted aria-haspopup="listbox" button (no role="combobox", no aria-controls)
      const pickLazyAria = await selectOption(
        session,
        snap,
        byId(snap, 'testid_aria-lazy-trigger'),
        'JSON',
      );
      assert.equal(
        pickLazyAria.status,
        'succeeded',
        JSON.stringify(pickLazyAria.data),
      );
      snap = pickLazyAria.data;
      assert.equal(
        byId(snap, 'testid_aria-lazy-result')?.text,
        '当前导出格式：JSON',
      );

      // 6a. AntD .ant-select-multiple refused before clicking (stateVersion unchanged)
      const multiRes = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-multi-trigger'),
        '标签A',
      );
      assert.equal(multiRes.status, 'failed');
      assert.equal(multiRes.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
      assert.equal(multiRes.data.snapshot.stateVersion, snap.stateVersion);

      // 6b. Rollback fake option -> OPTION_NOT_APPLIED
      const rollbackRes = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-rollback-trigger'),
        '会回滚的选项',
      );
      assert.equal(rollbackRes.status, 'failed');
      assert.equal(rollbackRes.reasonCode, 'OPTION_NOT_APPLIED');
      snap = rollbackRes.data.snapshot;
      assert.equal(byId(snap, 'testid_antd-rollback-trigger')?.value, '稳定值');

      // 6c. Nested submit button -> POLICY_DENIED with 0 submits and Escape cleanup
      const unsafeRes = await selectOption(
        session,
        snap,
        byId(snap, 'testid_antd-unsafe-trigger'),
        '危险提交项',
      );
      assert.equal(unsafeRes.status, 'denied');
      assert.equal(unsafeRes.reasonCode, 'POLICY_DENIED');

      const state = await session.getPage().evaluate(() => ({
        ...window.customSelectFixture,
        unsafeHidden: document
          .getElementById('antd-unsafe-dropdown')
          .classList.contains('ant-select-dropdown-hidden'),
      }));
      assert.equal(state.elReadonlyTagPicked, 2);
      assert.equal(state.mousedownPicked, 1);
      assert.equal(state.ariaLazyOpened, 1);
      assert.equal(state.ariaLazyPicked, 1);
      assert.equal(state.multiClicked, 0);
      assert.equal(state.rollbackPicked, 1);
      assert.equal(state.unsafeOpened, 1);
      assert.equal(state.unsafeSubmitted, 0);
      assert.equal(state.unsafeHidden, true);
    },
  );
});
