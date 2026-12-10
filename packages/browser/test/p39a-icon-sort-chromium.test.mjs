/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { validateContract } from '@localqa/contracts';
import {
  BrowserManager,
  STABLE_REASON_CODES,
  captureBrowserSnapshot,
  snapshotIsPinnedIconButton,
} from '../dist/index.js';

async function listenHtml(html) {
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'x-content-type-options': 'nosniff',
    });
    res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

function targetFor(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId,
  };
}

// session.getSnapshot()/executeTool() return redacted snapshot clones, whereas
// snapshotPinnedIconButtons is keyed by raw uncloned BrowserSnapshot identity
// (used directly inside session/resolver/executor). Capture a discarded raw
// snapshot to verify process-local pinned-icon flags without evicting session
// witnesses.
async function captureRawSnapshot(page) {
  let publication;
  const rawSnap = await captureBrowserSnapshot(page, {
    prepare: {
      assertActive() {},
      prepared(pub) {
        publication = pub;
      },
    },
  });
  publication?.discard();
  return rawSnap;
}

const ICON_FIXTURE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>P39a Icon Click Fixture</title>
  <style>
    body { font-family: sans-serif; margin: 16px; }
    .el-input-group { display: inline-flex; align-items: center; gap: 4px; }
    .el-input__wrapper {
      display: inline-flex;
      align-items: center;
      border: 1px solid #dcdfe6;
      padding: 2px 8px;
      gap: 6px;
    }
    .el-input__inner { border: 0; outline: none; height: 28px; width: 180px; }
    .el-input__suffix { display: inline-flex; align-items: center; }
    .el-input__suffix-inner { display: inline-flex; align-items: center; gap: 6px; }
    .suffix-box {
      width: 24px;
      height: 24px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .suffix-box.is-disabled { opacity: 0.4; cursor: not-allowed; }
    .el-input__clear {
      width: 16px;
      height: 16px;
      display: inline-block;
      cursor: pointer;
    }
    .el-icon-refresh {
      width: 20px;
      height: 20px;
      display: inline-block;
      cursor: pointer;
    }
    .decoy-icon {
      width: 16px;
      height: 16px;
      display: inline-block;
    }
    .decoy-clickable {
      width: 16px;
      height: 16px;
      display: inline-block;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <main>
    <!-- 1. Plain FcSearchPower with readonly cascader input + keyword input + pure icon div.suffix-box -->
    <div class="el-input el-input-group fc-search-power" id="plain-search">
      <div class="el-input-group__prepend">
        <div class="el-cascader">
          <div class="el-input">
            <div class="el-input__wrapper">
              <input class="el-input__inner" type="text" readonly placeholder="选择字段" aria-label="筛选字段" />
            </div>
          </div>
        </div>
      </div>
      <div class="el-input__wrapper">
        <input id="plain-input" class="el-input__inner" type="text" placeholder="请输入关键字" aria-label="关键字" />
        <span class="el-input__suffix">
          <span class="el-input__suffix-inner" id="plain-suffix-inner">
            <div id="plain-search-icon" class="suffix-box">
              <i class="el-icon-search"></i>
            </div>
          </span>
        </span>
      </div>
    </div>

    <!-- 2. Same pure-icon div.suffix-box placed inside <form method="post"> alongside a real submit button -->
    <form id="post-form" method="post" action="/api/save">
      <div class="el-input">
        <div class="el-input__wrapper">
          <input id="post-input" class="el-input__inner" type="text" placeholder="表单内搜索" aria-label="表单内搜索" />
          <span class="el-input__suffix">
            <div id="post-search-icon" class="suffix-box">
              <i class="el-icon-search"></i>
            </div>
          </span>
        </div>
      </div>
      <button id="real-post-submit" type="submit">确认保存</button>
    </form>

    <!-- 3. Disabled suffix-box (has click binding + .is-disabled with cursor: not-allowed) -->
    <div class="el-input">
      <div class="el-input__wrapper">
        <input id="disabled-box-input" class="el-input__inner" type="text" aria-label="禁用图标框" />
        <span class="el-input__suffix">
          <div id="disabled-search-icon" class="suffix-box is-disabled" onclick="window.p39aState.disabledClicks++">
            <i class="el-icon-search"></i>
          </div>
        </span>
      </div>
    </div>

    <!-- 4. Standalone cursor:pointer refresh icon (not inside an input affix) -->
    <div id="toolbar">
      <i id="standalone-refresh" class="el-icon-refresh"></i>
    </div>

    <!-- 5. Decorative & forbidden icons that must NEVER enter the snapshot -->
    <div id="decoys"></div>

    <div id="status-line">idle</div>
  </main>

  <script>
    window.p39aState = {
      plainSearchClicks: 0,
      plainClearClicks: 0,
      postSearchClicks: 0,
      postSubmitCount: 0,
      refreshClicks: 0,
      disabledClicks: 0,
      lastQuery: '',
    };

    const statusLine = document.getElementById('status-line');
    const plainInput = document.getElementById('plain-input');
    const plainSuffixInner = document.getElementById('plain-suffix-inner');
    const plainSearchIcon = document.getElementById('plain-search-icon');

    function syncClearIcon() {
      const existing = document.getElementById('plain-clear-icon');
      if (plainInput.value && !existing) {
        const clearEl = document.createElement('i');
        clearEl.id = 'plain-clear-icon';
        clearEl.className = 'el-input__clear el-icon-circle-close';
        clearEl.addEventListener('click', () => {
          window.p39aState.plainClearClicks++;
          plainInput.value = '';
          window.p39aState.lastQuery = '';
          statusLine.textContent = 'cleared:' + window.p39aState.plainClearClicks;
          clearEl.remove();
        });
        plainSuffixInner.insertBefore(clearEl, plainSearchIcon);
      } else if (!plainInput.value && existing) {
        existing.remove();
      }
    }
    plainInput.addEventListener('input', syncClearIcon);

    plainSearchIcon.addEventListener('click', () => {
      window.p39aState.plainSearchClicks++;
      window.p39aState.lastQuery = plainInput.value;
      statusLine.textContent =
        'searched:' + plainInput.value + '#' + window.p39aState.plainSearchClicks;
    });

    document.getElementById('post-search-icon').addEventListener('click', () => {
      window.p39aState.postSearchClicks++;
      statusLine.textContent =
        'post-searched:' +
        document.getElementById('post-input').value +
        '#' +
        window.p39aState.postSearchClicks;
    });

    document.getElementById('post-form').addEventListener('submit', (e) => {
      e.preventDefault();
      window.p39aState.postSubmitCount++;
    });

    document.getElementById('standalone-refresh').addEventListener('click', () => {
      window.p39aState.refreshClicks++;
      statusLine.textContent = 'refreshed:' + window.p39aState.refreshClicks;
    });

    // Populate 30 decorative / forbidden icons
    const decoys = document.getElementById('decoys');
    for (let i = 0; i < 10; i++) {
      const info = document.createElement('i');
      info.className = 'decoy-icon el-icon-info';
      decoys.appendChild(info);

      const nonClickableSearch = document.createElement('i');
      nonClickableSearch.className = 'decoy-icon el-icon-search';
      decoys.appendChild(nonClickableSearch);

      const forbiddenDelete = document.createElement('i');
      forbiddenDelete.className = 'decoy-clickable el-icon-delete';
      decoys.appendChild(forbiddenDelete);
    }
    const tagClose = document.createElement('i');
    tagClose.className = 'decoy-clickable el-tag__close el-icon-close';
    decoys.appendChild(tagClose);
    const arrow = document.createElement('i');
    arrow.className = 'decoy-clickable el-icon-arrow-down';
    decoys.appendChild(arrow);
  </script>
</body>
</html>`;

const SORT_FIXTURE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>P39a Sort Table Fixture</title>
  <style>
    body { font-family: sans-serif; margin: 16px; }
    table { border-collapse: collapse; margin-bottom: 16px; }
    th, td { border: 1px solid #ebeef5; padding: 6px 10px; }
    th.is-sortable, th.ant-table-column-has-sorters { cursor: pointer; }
    .caret-wrapper { display: inline-flex; flex-direction: column; margin-left: 4px; }
    .sort-caret { width: 8px; height: 8px; display: inline-block; }
    .ant-table-column-sorters { display: inline-flex; align-items: center; gap: 4px; }
    .ant-table-column-sorter { display: inline-flex; flex-direction: column; font-size: 10px; }
  </style>
</head>
<body>
  <main>
    <!-- 1. Element Plus 22-column wide table -->
    <div class="el-table">
      <table>
        <thead><tr id="el-head-row"></tr></thead>
        <tbody id="el-tbody">
          <tr><td colspan="22">Row 1</td></tr>
        </tbody>
      </table>
    </div>

    <!-- 2. AntD sortable table -->
    <div class="ant-table">
      <table>
        <thead>
          <tr>
            <th id="antd-alert-th" class="ant-table-cell ant-table-column-has-sorters">
              <div class="ant-table-column-sorters">
                <span class="ant-table-column-title">告警数</span>
                <span class="ant-table-column-sorter ant-table-column-sorter-full">
                  <span class="ant-table-column-sorter-inner">
                    <span id="antd-up" class="anticon ant-table-column-sorter-up">▲</span>
                    <span id="antd-down" class="anticon ant-table-column-sorter-down active">▼</span>
                  </span>
                </span>
              </div>
            </th>
            <th class="ant-table-cell">
              <span class="ant-table-column-title">固定列</span>
            </th>
          </tr>
        </thead>
        <tbody id="antd-tbody">
          <tr><td>99</td><td>ok</td></tr>
        </tbody>
      </table>
    </div>
  </main>

  <script>
    // Build 22 Element Plus sortable columns with "更新时间" defaulting to descending
    const cols = Array.from({ length: 22 }, (_, i) =>
      i === 20 ? '更新时间' : '字段' + (i + 1),
    );
    const elHeadRow = document.getElementById('el-head-row');
    let elOrder = 'descending';
    const elCycle = { descending: null, null: 'ascending', ascending: 'descending' };

    cols.forEach((label, idx) => {
      const th = document.createElement('th');
      const isTarget = label === '更新时间';
      th.className =
        'el-table_1_column_' +
        (idx + 1) +
        (isTarget ? ' descending' : '') +
        ' is-leaf is-sortable el-table__cell';
      const cell = document.createElement('div');
      cell.className = 'cell';
      cell.appendChild(document.createTextNode(label));
      const carets = document.createElement('span');
      carets.className = 'caret-wrapper';
      const up = document.createElement('i');
      up.className = 'sort-caret ascending';
      const down = document.createElement('i');
      down.className = 'sort-caret descending';
      carets.append(up, down);
      cell.appendChild(carets);
      th.appendChild(cell);

      if (isTarget) {
        th.addEventListener('click', () => {
          elOrder = elCycle[String(elOrder)];
          th.classList.remove('ascending', 'descending');
          if (elOrder) th.classList.add(elOrder);
        });
      }
      elHeadRow.appendChild(th);
    });

    // AntD 3-state cycle: descending -> default -> ascending -> descending
    let antdOrder = 'descending';
    const antdTh = document.getElementById('antd-alert-th');
    const antdUp = document.getElementById('antd-up');
    const antdDown = document.getElementById('antd-down');
    antdTh.addEventListener('click', () => {
      antdOrder = elCycle[String(antdOrder)];
      antdUp.classList.toggle('active', antdOrder === 'ascending');
      antdDown.classList.toggle('active', antdOrder === 'descending');
    });
  </script>
</body>
</html>`;

test('Chromium P39a: pure-icon div.suffix-box (plain & in POST form), el-input__clear, standalone refresh, disabled check, remount refusal, and decorative filtering', async () => {
  const fixture = await listenHtml(ICON_FIXTURE_HTML);
  const manager = new BrowserManager();
  let session;
  try {
    session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [fixture.origin],
      mode: 'non_submitting',
    });
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${fixture.origin}/icons` },
    });
    assert.equal(nav.status, 'succeeded', JSON.stringify(nav.reasonCode));

    let snap = await session.getSnapshot({ forceFresh: true });
    assert.equal(validateContract('BrowserSnapshot', snap).success, true);

    const plainInput = snap.nodes.find((n) => n.name === '关键字');
    const postInput = snap.nodes.find((n) => n.name === '表单内搜索');
    const disabledInput = snap.nodes.find((n) => n.name === '禁用图标框');
    assert.ok(plainInput && postInput && disabledInput);

    // 1. Plain FcSearchPower div.suffix-box exposed with relatedNodeId = plainInput
    const plainSearchBtn = snap.nodes.find(
      (n) =>
        n.role === 'button' &&
        n.name === '搜索' &&
        n.relatedNodeId === plainInput.nodeId,
    );
    assert.ok(plainSearchBtn, 'expected plain div.suffix-box search icon');
    assert.equal(plainSearchBtn.text, '');
    assert.equal(plainSearchBtn.enabled, true);

    // 2. Standalone refresh icon exposed WITHOUT relatedNodeId
    const refreshBtn = snap.nodes.find(
      (n) => n.role === 'button' && n.name === '刷新',
    );
    assert.ok(refreshBtn, 'expected standalone cursor:pointer refresh icon');
    assert.equal(refreshBtn.relatedNodeId, undefined);

    // 3. Decorative & forbidden icons (32 total) must NOT enter snapshot
    const publicIconButtons = snap.nodes.filter(
      (n) => n.role === 'button' && n.text === '',
    );
    assert.equal(
      publicIconButtons.length,
      4,
      'only 3 suffix-box search icons + 1 standalone refresh icon should be admitted (0 decoys)',
    );
    assert.deepEqual(
      publicIconButtons.map((n) => n.name),
      ['搜索', '搜索', '搜索', '刷新'],
    );

    // Also verify the raw uncloned snapshot carries exact pinned-icon WeakMap flags
    const rawSnap = await captureRawSnapshot(session.getPage());
    const rawPinnedButtons = rawSnap.nodes.filter((n) =>
      snapshotIsPinnedIconButton(rawSnap, n.frameId, n.nodeId),
    );
    assert.equal(
      rawPinnedButtons.length,
      4,
      'raw snapshot should mark exactly the 4 pure-icon buttons as pinned',
    );
    assert.deepEqual(
      rawPinnedButtons.map((n) => n.name),
      ['搜索', '搜索', '搜索', '刷新'],
    );

    // 4. Type into plain input -> renders el-input__clear -> click div.suffix-box -> click el-input__clear
    const typed = await session.executeTool({
      name: 'type_text',
      args: { target: targetFor(snap, plainInput), text: 'admin' },
    });
    assert.equal(typed.status, 'succeeded', JSON.stringify(typed.reasonCode));
    snap = typed.data;

    const plainInputAfter = snap.nodes.find((n) => n.name === '关键字');
    const searchBtnAfter = snap.nodes.find(
      (n) =>
        n.role === 'button' &&
        n.name === '搜索' &&
        n.relatedNodeId === plainInputAfter.nodeId,
    );
    const clearBtnAfter = snap.nodes.find(
      (n) =>
        n.role === 'button' &&
        n.name === '清除' &&
        n.relatedNodeId === plainInputAfter.nodeId,
    );
    assert.ok(searchBtnAfter, 'search icon remains visible after typing');
    assert.ok(clearBtnAfter, 'el-input__clear icon appears after typing');

    const clickSearch = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snap, searchBtnAfter) },
    });
    assert.equal(
      clickSearch.status,
      'succeeded',
      `expected div.suffix-box click to succeed, got ${clickSearch.reasonCode}`,
    );
    snap = clickSearch.data;
    assert.deepEqual(
      await session.getPage().evaluate(() => ({
        clicks: window.p39aState.plainSearchClicks,
        lastQuery: window.p39aState.lastQuery,
      })),
      { clicks: 1, lastQuery: 'admin' },
    );

    // Click el-input__clear to clear input
    const clearBtnNow = snap.nodes.find(
      (n) => n.role === 'button' && n.name === '清除',
    );
    assert.ok(clearBtnNow);
    const clickClear = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snap, clearBtnNow) },
    });
    assert.equal(clickClear.status, 'succeeded', clickClear.reasonCode);
    snap = clickClear.data;
    assert.equal(
      await session.getPage().evaluate(() => window.p39aState.plainClearClicks),
      1,
    );

    // 5. Click standalone refresh icon
    const refreshNow = snap.nodes.find(
      (n) => n.role === 'button' && n.name === '刷新',
    );
    assert.ok(refreshNow);
    const clickRefresh = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snap, refreshNow) },
    });
    assert.equal(clickRefresh.status, 'succeeded', clickRefresh.reasonCode);
    snap = clickRefresh.data;
    assert.equal(
      await session.getPage().evaluate(() => window.p39aState.refreshClicks),
      1,
    );

    // 6. Click div.suffix-box inside <form method="post"> must SUCCEED, while real <button type="submit"> is DENIED
    const postInputNow = snap.nodes.find((n) => n.name === '表单内搜索');
    const postSearchBtn = snap.nodes.find(
      (n) =>
        n.role === 'button' &&
        n.name === '搜索' &&
        n.relatedNodeId === postInputNow.nodeId,
    );
    assert.ok(postSearchBtn);
    const clickPostSearch = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snap, postSearchBtn) },
    });
    assert.equal(
      clickPostSearch.status,
      'succeeded',
      `div.suffix-box inside <form method="post"> should not be falsely blocked (got ${clickPostSearch.reasonCode})`,
    );
    snap = clickPostSearch.data;
    assert.equal(
      await session.getPage().evaluate(() => window.p39aState.postSearchClicks),
      1,
    );

    const realSubmitBtn = snap.nodes.find(
      (n) => n.role === 'button' && n.text === '确认保存',
    );
    assert.ok(realSubmitBtn);
    const clickRealSubmit = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snap, realSubmitBtn) },
    });
    assert.equal(clickRealSubmit.status, 'denied');
    assert.equal(clickRealSubmit.reasonCode, STABLE_REASON_CODES.POLICY_DENIED);
    assert.equal(
      await session.getPage().evaluate(() => window.p39aState.postSubmitCount),
      0,
    );

    // 7. Disabled non-native div.suffix-box.is-disabled rejects with TARGET_DISABLED
    const disabledInputNow = snap.nodes.find((n) => n.name === '禁用图标框');
    const disabledBtn = snap.nodes.find(
      (n) =>
        n.role === 'button' &&
        n.name === '搜索' &&
        n.relatedNodeId === disabledInputNow.nodeId,
    );
    assert.ok(disabledBtn);
    assert.equal(disabledBtn.enabled, false);
    const clickDisabled = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snap, disabledBtn) },
    });
    assert.equal(clickDisabled.status, 'failed');
    assert.equal(clickDisabled.reasonCode, STABLE_REASON_CODES.TARGET_DISABLED);
    assert.equal(
      await session.getPage().evaluate(() => window.p39aState.disabledClicks),
      0,
    );

    // 8. Replacing the pinned div.suffix-box node in DOM must refuse click (never rebind blindly)
    const plainInputLatest = snap.nodes.find((n) => n.name === '关键字');
    const pinnedToReplace = snap.nodes.find(
      (n) =>
        n.role === 'button' &&
        n.name === '搜索' &&
        n.relatedNodeId === plainInputLatest.nodeId,
    );
    assert.ok(pinnedToReplace);
    await session.getPage().evaluate(() => {
      const oldEl = document.getElementById('plain-search-icon');
      const clone = oldEl.cloneNode(true);
      clone.addEventListener('click', () => {
        window.p39aState.plainSearchClicks += 100;
      });
      oldEl.replaceWith(clone);
    });
    const clickReplaced = await session.executeTool({
      name: 'click',
      args: { target: targetFor(snap, pinnedToReplace) },
    });
    assert.notEqual(clickReplaced.status, 'succeeded');
    assert.equal(
      await session
        .getPage()
        .evaluate(() => window.p39aState.plainSearchClicks),
      1,
    );
  } finally {
    if (session) await session.close();
    await manager.close();
    await fixture.close();
  }
});

test('Chromium P39a: Element Plus 22-column wide table and AntD sortable header cycle value across 排序：降序 → 排序：默认 → 排序：升序', async () => {
  const fixture = await listenHtml(SORT_FIXTURE_HTML);
  const manager = new BrowserManager();
  let session;
  try {
    session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [fixture.origin],
      mode: 'non_submitting',
    });
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${fixture.origin}/sort` },
    });
    assert.equal(nav.status, 'succeeded', JSON.stringify(nav.reasonCode));

    let snap = await session.getSnapshot({ forceFresh: true });
    assert.equal(validateContract('BrowserSnapshot', snap).success, true);

    // Verify 22 Element Plus columns: "更新时间" is descending, 21 others are default, 0 sort-caret buttons
    const findHeader = (label) =>
      snap.nodes.find(
        (n) => n.visible && n.role === 'statictext' && n.text === label,
      );
    const updated0 = findHeader('更新时间');
    assert.ok(updated0);
    assert.equal(updated0.name, '更新时间');
    assert.equal(updated0.value, '排序：降序');
    const col1 = findHeader('字段1');
    assert.ok(col1);
    assert.equal(col1.value, '排序：默认');
    assert.equal(snap.nodes.filter((n) => n.value === '排序：默认').length, 21);

    // Click Element Plus "更新时间" 3 times: 降序 -> 默认 -> 升序 -> 降序
    for (const expectedValue of ['排序：默认', '排序：升序', '排序：降序']) {
      const target = findHeader('更新时间');
      assert.ok(target);
      const res = await session.executeTool({
        name: 'click',
        args: { target: targetFor(snap, target) },
      });
      assert.equal(res.status, 'succeeded', res.reasonCode);
      snap = res.data;
      const after = findHeader('更新时间');
      assert.ok(after);
      assert.equal(after.role, 'statictext');
      assert.equal(after.name, '更新时间');
      assert.equal(after.value, expectedValue);
    }

    // Verify AntD sortable header cycles 降序 -> 默认 -> 升序 while fixed column has undefined value
    const fixedCol = findHeader('固定列');
    assert.ok(fixedCol);
    assert.equal(fixedCol.value, undefined);

    const antd0 = findHeader('告警数');
    assert.ok(antd0);
    assert.equal(antd0.value, '排序：降序');

    for (const expectedValue of ['排序：默认', '排序：升序']) {
      const target = findHeader('告警数');
      assert.ok(target);
      const res = await session.executeTool({
        name: 'click',
        args: { target: targetFor(snap, target) },
      });
      assert.equal(res.status, 'succeeded', res.reasonCode);
      snap = res.data;
      const after = findHeader('告警数');
      assert.ok(after);
      assert.equal(after.value, expectedValue);
    }
  } finally {
    if (session) await session.close();
    await manager.close();
    await fixture.close();
  }
});
