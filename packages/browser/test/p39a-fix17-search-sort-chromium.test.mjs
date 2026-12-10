/* global document, window */
// Chromium E2E: verifies FIX-17 Scenario 7 (FcSearchPower pure-icon search & clear
// buttons, Enter no-op -> PressNoEffectHint -> click search icon -> filtered list +
// clear restore) and Scenario 8 (22-column FcTable 3-state sort direction visibility
// in SnapshotNode.value + describeSortChanges + extractFieldValues).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager, getPressNoEffectHint } from '../dist/index.js';
import { describeSortChanges } from '../../../apps/worker/dist/observation-text-diff.js';
import { extractFieldValues } from '../../../apps/worker/dist/index.js';

const FIXTURE_HTML_URL = new URL(
  '../../test-fixture/public/fix-17-custom-selects.html',
  import.meta.url,
);
const FIXTURE_CSS_URL = new URL(
  '../../test-fixture/public/style.css',
  import.meta.url,
);

const SCENARIO_8_COLUMNS = [
  '序号',
  '名称',
  '类型',
  '状态',
  '来源',
  '目标',
  '策略',
  '优先级',
  '负责人',
  '集群',
  '节点',
  '标签',
  '版本',
  '环境',
  '耗时',
  '成功率',
  '触发方式',
  '告警数',
  '风险分',
  '创建时间',
  '更新时间',
  '备注',
];

async function host(t) {
  const [fixtureHtml, fixtureCss] = await Promise.all([
    readFile(FIXTURE_HTML_URL, 'utf8'),
    readFile(FIXTURE_CSS_URL, 'utf8').catch(() => ''),
  ]);
  const searchRequests = [];
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (parsed.pathname === '/fix-17-custom-selects.html') {
      if (parsed.searchParams.has('searchField')) {
        searchRequests.push({
          scope: parsed.searchParams.get('searchScope'),
          field: parsed.searchParams.get('searchField'),
          keyword: parsed.searchParams.get('keyword'),
        });
      }
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(fixtureHtml);
      return;
    }
    if (parsed.pathname === '/style.css') {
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
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    searchRequests,
  };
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

function byId(snapshot, nodeId) {
  return snapshot.nodes.find((n) => n.nodeId === nodeId);
}

test('FIX-17 Scenario 7a/7b: FcSearchPower pure-icon search button, Enter no-op PressNoEffectHint (0 auto-click), click search icon filters list, and clear icon restores list', async (t) => {
  const { origin, searchRequests } = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-17-custom-selects.html',
    async (session, initial) => {
      const page = session.getPage();
      let snap = initial;

      // Verify Scenario 7a .suffix-box > i.el-icon-search has strictly no role/aria-label/title/tabindex/text
      const pureIconMeta = await page.evaluate(() => {
        const box = document.querySelector(
          '#fc-audit-search > .el-input__wrapper > .el-input__suffix > .suffix-box',
        );
        const icon = box?.querySelector('i.el-icon-search');
        return {
          hasBox: Boolean(box),
          hasIcon: Boolean(icon),
          boxRole: box?.getAttribute('role'),
          boxAriaLabel: box?.getAttribute('aria-label'),
          boxTitle: box?.getAttribute('title'),
          boxTabindex: box?.getAttribute('tabindex'),
          boxText: box?.textContent?.trim() ?? '',
          iconRole: icon?.getAttribute('role'),
          iconAriaLabel: icon?.getAttribute('aria-label'),
          iconTitle: icon?.getAttribute('title'),
          iconTabindex: icon?.getAttribute('tabindex'),
          iconText: icon?.textContent?.trim() ?? '',
        };
      });
      assert.deepEqual(pureIconMeta, {
        hasBox: true,
        hasIcon: true,
        boxRole: null,
        boxAriaLabel: null,
        boxTitle: null,
        boxTabindex: null,
        boxText: '',
        iconRole: null,
        iconAriaLabel: null,
        iconTitle: null,
        iconTabindex: null,
        iconText: '',
      });

      const findAuditInput = (s) =>
        s.nodes.find(
          (n) =>
            n.visible &&
            n.name === '操作日志关键字' &&
            (n.role === 'text' ||
              n.role === 'textbox' ||
              n.role === 'searchbox'),
        );
      const findAuditSearchBtn = (s) => {
        const input = findAuditInput(s);
        assert.ok(input, 'expected 操作日志关键字 input node');
        return s.nodes.find(
          (n) =>
            n.visible &&
            n.role === 'button' &&
            n.name === '搜索' &&
            n.relatedNodeId === input.nodeId,
        );
      };
      const findAuditClearBtn = (s) => {
        const input = findAuditInput(s);
        assert.ok(input, 'expected 操作日志关键字 input node');
        return s.nodes.find(
          (n) =>
            n.visible &&
            n.role === 'button' &&
            n.name === '清除' &&
            n.relatedNodeId === input.nodeId,
        );
      };

      const initialSearchBtn = findAuditSearchBtn(snap);
      assert.ok(
        initialSearchBtn?.enabled,
        'pure-icon div.suffix-box must be exposed as visible enabled button named 搜索 with relatedNodeId=inputNodeId',
      );
      assert.equal(initialSearchBtn.text, '');
      assert.equal(findAuditClearBtn(snap), undefined);

      // 1. Clicking search icon with NO field selected opens cascader dropdown without querying
      const openViaIcon = await session.executeTool({
        name: 'click',
        args: { target: targetOf(snap, initialSearchBtn) },
      });
      assert.equal(openViaIcon.status, 'succeeded');
      snap = openViaIcon.data;
      const stateAfterIconOpen = await page.evaluate(() => ({
        ...window.customSelectFixture,
        popperVisible:
          document.getElementById('fc-audit-popper').style.display !== 'none',
      }));
      assert.equal(stateAfterIconOpen.searchIconOpenedCascader, 1);
      assert.equal(stateAfterIconOpen.searchIconTriggered, 0);
      assert.equal(stateAfterIconOpen.popperVisible, true);
      assert.equal(searchRequests.length, 0);

      // 2. Select "操作人" via cascader trigger (close popper first or pick leaf)
      const pickOperator = await session.executeTool({
        name: 'select_option',
        args: {
          value: '操作人',
          target: targetOf(
            snap,
            byId(snap, 'testid_fc-audit-cascader-trigger'),
          ),
        },
      });
      assert.equal(pickOperator.status, 'succeeded');
      snap = pickOperator.data;
      assert.equal(
        byId(snap, 'testid_fc-audit-cascader-trigger')?.value,
        '操作人',
      );

      // 3. Clicking search icon with field selected but empty input only focuses input
      const focusViaIcon = await session.executeTool({
        name: 'click',
        args: { target: targetOf(snap, findAuditSearchBtn(snap)) },
      });
      assert.equal(focusViaIcon.status, 'succeeded');
      snap = focusViaIcon.data;
      assert.equal(
        await page.evaluate(
          () => window.customSelectFixture.searchIconFocusedInput,
        ),
        1,
      );
      assert.equal(findAuditInput(snap)?.focused, true);
      assert.equal(searchRequests.length, 0);

      // 4. Type keyword "admin" -> renders pure-icon clear button named "清除"
      const typed = await session.executeTool({
        name: 'type_text',
        args: {
          text: 'admin',
          target: targetOf(snap, findAuditInput(snap)),
        },
      });
      assert.equal(typed.status, 'succeeded');
      snap = typed.data;
      assert.equal(findAuditInput(snap)?.value, 'admin');
      const clearBtnAfterType = findAuditClearBtn(snap);
      assert.ok(
        clearBtnAfterType?.enabled,
        'non-empty keyword input must expose clear icon button named 清除',
      );

      // 5. press(Enter) on keyword input -> 0 requests, 0 DOM changes, 0 auto-clicks, PressNoEffectHint points to search button!
      const pressRes = await session.executeTool({
        name: 'press',
        args: {
          key: 'Enter',
          target: targetOf(snap, findAuditInput(snap)),
        },
      });
      assert.equal(pressRes.status, 'succeeded');
      snap = pressRes.data;
      const hint = getPressNoEffectHint(pressRes);
      assert.ok(
        hint,
        'press(Enter) with no effect must attach PressNoEffectHint',
      );
      const searchBtnAfterPress = findAuditSearchBtn(snap);
      assert.ok(searchBtnAfterPress);
      assert.equal(hint.key, 'Enter');
      assert.equal(hint.searchButtonNodeId, searchBtnAfterPress.nodeId);
      assert.equal(hint.searchButtonName, '搜索');
      assert.ok(hint.message.includes(searchBtnAfterPress.nodeId));
      assert.equal(
        await page.evaluate(
          () => window.customSelectFixture.searchEnterIgnored,
        ),
        1,
      );
      assert.equal(
        await page.evaluate(
          () => window.customSelectFixture.searchIconTriggered,
        ),
        0,
        'press(Enter) must never auto-click the search icon',
      );
      assert.equal(searchRequests.length, 0);

      // 6. Now click the exact searchButtonNodeId recommended by PressNoEffectHint -> triggers real request & filters list!
      const clickSearch = await session.executeTool({
        name: 'click',
        args: { target: targetOf(snap, searchBtnAfterPress) },
      });
      assert.equal(clickSearch.status, 'succeeded');
      snap = clickSearch.data;
      assert.equal(
        await page.evaluate(
          () => window.customSelectFixture.searchIconTriggered,
        ),
        1,
      );
      assert.equal(searchRequests.length, 1);
      assert.deepEqual(searchRequests[0], {
        scope: 'audit',
        field: '操作人',
        keyword: 'admin',
      });
      assert.match(
        byId(snap, 'testid_fc-audit-list-summary')?.text ?? '',
        /命中 1 条.*操作人：admin/,
      );
      const filteredItems = await page.evaluate(() =>
        Array.from(document.querySelectorAll('#fc-audit-list li')).map((li) =>
          li.textContent.trim(),
        ),
      );
      assert.equal(filteredItems.length, 1);
      assert.match(filteredItems[0], /^admin \|/);
      const criteriaText = await page.evaluate(
        () => document.getElementById('fc-audit-criteria')?.innerText ?? '',
      );
      assert.match(criteriaText, /操作人：admin/);

      // 7. Click the clear icon button (name="清除") -> clears input & restores full 4-item list
      const clearBtn = findAuditClearBtn(snap);
      assert.ok(clearBtn?.enabled);
      const clickClear = await session.executeTool({
        name: 'click',
        args: { target: targetOf(snap, clearBtn) },
      });
      assert.equal(clickClear.status, 'succeeded');
      snap = clickClear.data;
      assert.equal(
        await page.evaluate(
          () => window.customSelectFixture.searchClearClicked,
        ),
        1,
      );
      assert.equal(findAuditInput(snap)?.value, '');
      assert.equal(findAuditClearBtn(snap), undefined);
      assert.equal(
        byId(snap, 'testid_fc-audit-list-summary')?.text,
        '操作日志列表：共 4 条',
      );
      const restoredCount = await page.evaluate(
        () => document.querySelectorAll('#fc-audit-list li').length,
      );
      assert.equal(restoredCount, 4);
    },
  );
});

test('FIX-17 Scenario 8: 22-column FcTable exposes "排序：降序" on 更新时间 and "排序：默认" on other 21 columns, cycles 3 states with describeSortChanges & real row reordering', async (t) => {
  const { origin } = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/fix-17-custom-selects.html',
    async (session, initial) => {
      const page = session.getPage();
      let snap = initial;

      const findHeader = (s, colName) =>
        s.nodes.find(
          (n) => n.visible && n.role === 'statictext' && n.text === colName,
        );

      // Verify all 22 sortable columns expose sort direction in SnapshotNode.value
      const initialUpdatedHeader = findHeader(snap, '更新时间');
      assert.equal(initialUpdatedHeader?.value, '排序：降序');
      for (const col of SCENARIO_8_COLUMNS) {
        if (col === '更新时间') continue;
        const header = findHeader(snap, col);
        assert.equal(
          header?.value,
          '排序：默认',
          `expected column "${col}" to have value "排序：默认", got ${JSON.stringify(header)}`,
        );
      }

      // extractFieldValues must skip all 21 "排序：默认" columns and keep only active "更新时间=排序：降序"
      const fieldValues = extractFieldValues(snap);
      assert.ok(fieldValues.includes('更新时间=排序：降序'));
      assert.equal(
        fieldValues.some((entry) => entry.includes('排序：默认')),
        false,
      );

      // Show 3 data rows so we verify both <th> sort state and real row reordering
      const showRows = await session.executeTool({
        name: 'click',
        args: {
          target: targetOf(snap, byId(snap, 'testid_fc-table-toggle-rows')),
        },
      });
      assert.equal(showRows.status, 'succeeded');
      snap = showRows.data;
      const readRowNames = () =>
        page.evaluate(() =>
          Array.from(document.querySelectorAll('#fc-wide-table-body tr')).map(
            (tr) => tr.children[1]?.textContent?.trim(),
          ),
        );
      assert.deepEqual(await readRowNames(), [
        '基线巡检-A',
        '基线巡检-B',
        '基线巡检-C',
      ]);

      // Click 更新时间 3 times: 排序：降序 -> 排序：默认 -> 排序：升序 -> 排序：降序
      const transitions = [
        {
          expectedValue: '排序：默认',
          expectedDiff: ['更新时间：排序：降序 → 排序：默认'],
          expectedRows: ['基线巡检-B', '基线巡检-A', '基线巡检-C'],
        },
        {
          expectedValue: '排序：升序',
          expectedDiff: ['更新时间：排序：默认 → 排序：升序'],
          expectedRows: ['基线巡检-C', '基线巡检-B', '基线巡检-A'],
        },
        {
          expectedValue: '排序：降序',
          expectedDiff: ['更新时间：排序：升序 → 排序：降序'],
          expectedRows: ['基线巡检-A', '基线巡检-B', '基线巡检-C'],
        },
      ];

      for (const step of transitions) {
        const beforeSnap = snap;
        const header = findHeader(beforeSnap, '更新时间');
        assert.ok(header);
        const clickRes = await session.executeTool({
          name: 'click',
          args: { target: targetOf(beforeSnap, header) },
        });
        assert.equal(clickRes.status, 'succeeded');
        snap = clickRes.data;
        assert.equal(findHeader(snap, '更新时间')?.value, step.expectedValue);
        assert.deepEqual(
          describeSortChanges(beforeSnap, snap),
          step.expectedDiff,
        );
        assert.deepEqual(await readRowNames(), step.expectedRows);
      }
    },
  );
});
