/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  BrowserManager,
  captureBrowserSnapshot,
  isPreDispatchVersionConflict,
  resolveTarget,
} from '../dist/index.js';

function identity() {
  return {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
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

test('Chromium: 3-state sort header allows 3 consecutive clicks (and 2 full cycles) while stopping round 3', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body>
      <table>
        <thead>
          <tr>
            <th aria-sort="none">
              <button type="button" data-testid="sort-updated">更新时间</button>
              <span class="ant-table-column-sorter-up">▲</span>
              <span class="ant-table-column-sorter-down">▼</span>
            </th>
          </tr>
        </thead>
        <tbody id="rows">
          <tr><td>Row-B</td></tr>
          <tr><td>Row-A</td></tr>
          <tr><td>Row-C</td></tr>
        </tbody>
      </table>
      <script>
        window.sortClicks = 0;
        const states = [
          { aria: 'none', up: false, down: false, order: ['Row-B', 'Row-A', 'Row-C'] },
          { aria: 'ascending', up: true, down: false, order: ['Row-A', 'Row-B', 'Row-C'] },
          { aria: 'descending', up: false, down: true, order: ['Row-C', 'Row-B', 'Row-A'] },
        ];
        let idx = 0;
        document.querySelector('[data-testid="sort-updated"]').addEventListener('click', () => {
          window.sortClicks++;
          idx = (idx + 1) % states.length;
          const s = states[idx];
          const th = document.querySelector('th');
          th.setAttribute('aria-sort', s.aria);
          document.querySelector('.ant-table-column-sorter-up').classList.toggle('active', s.up);
          document.querySelector('.ant-table-column-sorter-down').classList.toggle('active', s.down);
          const tbody = document.getElementById('rows');
          tbody.innerHTML = s.order.map((label) => '<tr><td>' + label + '</td></tr>').join('\\n');
        });
      </script>
    </body></html>`);

    let snapshot = await session.getSnapshot({ forceFresh: true });
    const clickSort = async () => {
      const btn = snapshot.nodes.find(
        (n) => n.nodeId === 'testid_sort-updated',
      );
      assert.ok(btn);
      const res = await session.executeTool({
        name: 'click',
        args: { target: targetFor(snapshot, btn) },
      });
      if (res.status === 'succeeded') snapshot = res.data;
      return res;
    };

    // 2 complete 3-state cycles (6 clicks: Default->Asc->Desc->Default x2) must succeed.
    for (let i = 0; i < 6; i++) {
      const res = await clickSort();
      assert.equal(
        res.status,
        'succeeded',
        `sort click #${i + 1} should succeed`,
      );
    }
    assert.equal(await page.evaluate(() => window.sortClicks), 6);

    // 7th click enters round 3 of the 3-state cycle and is refused pre-dispatch.
    const blocked = await clickSort();
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.reasonCode, 'REPEATED_ACTION_LIMIT');
    assert.equal(await page.evaluate(() => window.sortClicks), 6);

    // Also verify a 0-row table with only sort indicator classes (.ascending / .descending)
    // distinguishes states via getSnapshotStateDigest so 3 consecutive sort clicks succeed.
    await page.setContent(`<!doctype html><html><body>
      <table>
        <thead>
          <tr>
            <th class="sortable">
              <button type="button" data-testid="empty-sort">活跃时间</button>
            </th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
      <script>
        const modes = ['', 'ascending', 'descending'];
        let i = 0;
        document.querySelector('[data-testid="empty-sort"]').addEventListener('click', () => {
          i = (i + 1) % modes.length;
          const th = document.querySelector('th');
          th.classList.remove('ascending', 'descending');
          if (modes[i]) th.classList.add(modes[i]);
        });
      </script>
    </body></html>`);
    snapshot = await session.getSnapshot({ forceFresh: true });
    for (let step = 0; step < 3; step++) {
      const btn = snapshot.nodes.find((n) => n.nodeId === 'testid_empty-sort');
      assert.ok(btn);
      const res = await session.executeTool({
        name: 'click',
        args: { target: targetFor(snapshot, btn) },
      });
      assert.equal(
        res.status,
        'succeeded',
        `0-row sort click #${step + 1} should succeed`,
      );
      snapshot = res.data;
    }
  } finally {
    await session.close();
    await manager.close();
  }
});

test('Chromium: pagination 1->2->1 round-trip and truncated table forward pagination succeed without false REPEATED_ACTION_LIMIT', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body>
      <ul class="el-pager">
        <li class="number is-active"><button type="button" data-testid="p1" aria-label="第 1 页">1</button></li>
        <li class="number"><button type="button" data-testid="p2" aria-label="第 2 页">2</button></li>
        <li class="number"><button type="button" data-testid="p3" aria-label="第 3 页">3</button></li>
      </ul>
      <table><tbody id="rows"></tbody></table>
      <script>
        function renderPage(p) {
          document.querySelectorAll('.el-pager li').forEach((li, i) => {
            li.classList.toggle('is-active', i + 1 === p);
          });
          // 500 text rows exceed MAX_TEXT_NODES=400 so table is truncated, testing stateDigest + selected.
          const html = [];
          for (let i = 1; i <= 450; i++) {
            html.push('<tr><td>Page-' + p + '-Row-' + i + '</td></tr>');
          }
          document.getElementById('rows').innerHTML = html.join('');
        }
        renderPage(1);
        document.querySelector('[data-testid="p1"]').addEventListener('click', () => renderPage(1));
        document.querySelector('[data-testid="p2"]').addEventListener('click', () => renderPage(2));
        document.querySelector('[data-testid="p3"]').addEventListener('click', () => renderPage(3));
      </script>
    </body></html>`);

    let snapshot = await session.getSnapshot({ forceFresh: true });
    assert.equal(
      snapshot.truncated,
      true,
      'large table should trigger text truncation',
    );
    const clickPage = async (nodeId) => {
      const btn = snapshot.nodes.find((n) => n.nodeId === nodeId);
      assert.ok(btn, `${nodeId} must be present`);
      const res = await session.executeTool({
        name: 'click',
        args: { target: targetFor(snapshot, btn) },
      });
      if (res.status === 'succeeded') snapshot = res.data;
      return res;
    };

    // 1 -> 2 -> 1 -> 2 -> 1 -> 3 must all succeed.
    for (const id of [
      'testid_p2',
      'testid_p1',
      'testid_p2',
      'testid_p1',
      'testid_p3',
    ]) {
      const res = await clickPage(id);
      assert.equal(res.status, 'succeeded', `click ${id} should succeed`);
    }
  } finally {
    await session.close();
    await manager.close();
  }
});

test('Chromium: hover followed by click succeeds, inert button stops at 3rd click, and A<->B loop stops at round 3', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body>
      <button type="button" data-testid="menu-btn">操作菜单</button>
      <div id="tip" role="tooltip" style="display:none">悬停提示</div>
      <p id="menu-status">未点击</p>
      <button type="button" data-testid="inert-btn">无反应按钮</button>
      <button type="button" data-testid="toggle-btn">切换</button>
      <p id="toggle-state">A</p>
      <script>
        window.inertClicks = 0;
        window.toggleClicks = 0;
        const menuBtn = document.querySelector('[data-testid="menu-btn"]');
        menuBtn.addEventListener('mouseenter', () => {
          document.getElementById('tip').style.display = 'block';
        });
        menuBtn.addEventListener('click', () => {
          document.getElementById('menu-status').textContent = '已点击';
        });
        document.querySelector('[data-testid="inert-btn"]').addEventListener('click', () => {
          window.inertClicks++;
        });
        document.querySelector('[data-testid="toggle-btn"]').addEventListener('click', () => {
          window.toggleClicks++;
          const el = document.getElementById('toggle-state');
          el.textContent = el.textContent === 'A' ? 'B' : 'A';
        });
      </script>
    </body></html>`);

    let snapshot = await session.getSnapshot({ forceFresh: true });
    const runTool = async (name, nodeId) => {
      const node = snapshot.nodes.find((n) => n.nodeId === nodeId);
      assert.ok(node);
      const res = await session.executeTool({
        name,
        args: { target: targetFor(snapshot, node) },
      });
      if (res.status === 'succeeded') snapshot = res.data;
      return res;
    };

    // 1. Hover then click on the same button succeeds.
    assert.equal(
      (await runTool('hover', 'testid_menu-btn')).status,
      'succeeded',
    );
    assert.equal(
      (await runTool('click', 'testid_menu-btn')).status,
      'succeeded',
    );
    assert.equal(
      await page.evaluate(
        () => document.getElementById('menu-status').textContent,
      ),
      '已点击',
    );

    // 2. Inert button: 1st & 2nd succeed, 3rd refused before dispatch (inertClicks === 2).
    assert.equal(
      (await runTool('click', 'testid_inert-btn')).status,
      'succeeded',
    );
    assert.equal(
      (await runTool('click', 'testid_inert-btn')).status,
      'succeeded',
    );
    const inertBlocked = await runTool('click', 'testid_inert-btn');
    assert.equal(inertBlocked.status, 'failed');
    assert.equal(inertBlocked.reasonCode, 'REPEATED_ACTION_LIMIT');
    assert.equal(await page.evaluate(() => window.inertClicks), 2);

    // 3. True A<->B loop: 2 full rounds (4 clicks) succeed, round 3 entry blocked pre-dispatch.
    for (let i = 0; i < 4; i++) {
      assert.equal(
        (await runTool('click', 'testid_toggle-btn')).status,
        'succeeded',
        `toggle click #${i + 1} should succeed`,
      );
    }
    const loopBlocked = await runTool('click', 'testid_toggle-btn');
    assert.equal(loopBlocked.status, 'failed');
    assert.equal(loopBlocked.reasonCode, 'REPEATED_ACTION_LIMIT');
    assert.equal(await page.evaluate(() => window.toggleClicks), 4);
  } finally {
    await session.close();
    await manager.close();
  }
});

test('Chromium: sibling clear button, focus class, and >3000 background mutations do not cause VERSION_CONFLICT on press(Enter), while real remount still rejects and marks pre_dispatch', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body>
      <div id="clock">0</div>
      <div class="search-card">
        <div class="el-input">
          <input data-testid="query" type="text" placeholder="搜索关键词" class="el-input__inner">
        </div>
        <button type="button" data-testid="search-btn">查询</button>
      </div>
      <script>
        window.enterCount = 0;
        document.querySelector('[data-testid="query"]').addEventListener('keyup', (e) => {
          if (e.key === 'Enter') window.enterCount++;
        });
      </script>
    </body></html>`);

    const snapshot = await session.getSnapshot({ forceFresh: true });
    const input = snapshot.nodes.find((n) => n.nodeId === 'testid_query');
    assert.ok(input?.enterButtonNodeId);

    // Simulate Element Plus inserting a sibling clear 'x' button inside .el-input,
    // toggling visual focus class on <input>, and firing >3000 unrelated clock mutations.
    await page.evaluate(() => {
      const wrapper = document.querySelector('.el-input');
      const inp = document.querySelector('[data-testid="query"]');
      const suffix = document.createElement('span');
      suffix.className = 'el-input__suffix';
      suffix.textContent = '×';
      wrapper.appendChild(suffix);
      inp.classList.add('is-focus');
      inp.setAttribute('aria-describedby', 'hint-1');
      const clock = document.getElementById('clock');
      for (let i = 1; i <= 3200; i++) {
        clock.textContent = String(i);
      }
    });

    const pressed = await session.executeTool({
      name: 'press',
      args: { target: targetFor(snapshot, input), key: 'Enter' },
    });
    assert.equal(
      pressed.status,
      'succeeded',
      `press(Enter) should succeed without false VERSION_CONFLICT (got ${pressed.reasonCode})`,
    );
    assert.equal(await page.evaluate(() => window.enterCount), 1);

    // Real remount of the equivalent button must STILL reject with VERSION_CONFLICT
    // and be marked pre-dispatch.
    const fresh = pressed.data;
    const freshInput = fresh.nodes.find((n) => n.nodeId === 'testid_query');
    assert.ok(freshInput?.enterButtonNodeId);
    await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="search-btn"]');
      btn.outerHTML =
        '<button type="button" data-testid="search-btn">查询</button>';
    });
    const conflicted = await session.executeTool({
      name: 'press',
      args: { target: targetFor(fresh, freshInput), key: 'Enter' },
    });
    assert.equal(conflicted.status, 'denied');
    assert.equal(conflicted.reasonCode, 'VERSION_CONFLICT');
    assert.equal(isPreDispatchVersionConflict(conflicted), true);
  } finally {
    await session.close();
    await manager.close();
  }
});

test('Chromium: snapshot and resolver hooks recognize AntD non-div selector, AntD v3 placeholder, el-select-v2, and single-select .el-tag badge', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body>
      <div class="ant-select">
        <span class="ant-select-selector" data-testid="antd-span-select">
          <span class="ant-select-selection__placeholder">请选择字段</span>
        </span>
      </div>
      <div class="ant-select-dropdown">
        <div class="ant-select-item-option" data-testid="antd-opt">资产IP</div>
      </div>
      <div class="ant-select-dropdown ant-select-dropdown-hidden">
        <div class="ant-select-item-option" data-testid="antd-hidden-opt">隐藏项</div>
      </div>
      <div class="el-select-v2">
        <div class="el-select-v2__wrapper">
          <span class="el-select-v2__placeholder">告警规则-055</span>
        </div>
      </div>
      <div class="el-popper el-select-v2__popper" role="tooltip">
        <ul>
          <li class="el-select-dropdown__option-item">告警规则-056</li>
        </ul>
      </div>
      <div class="el-select">
        <div class="el-select__wrapper" data-testid="el-single-tag">
          <span class="el-select__selected-item"><span>运行中</span></span>
          <span class="el-tag">徽标</span>
        </div>
      </div>
    </body></html>`);

    const snapshot = await captureBrowserSnapshot(page, {
      pageId: randomUUID(),
    });

    const antdSpan = snapshot.nodes.find(
      (n) => n.nodeId === 'testid_antd-span-select',
    );
    assert.ok(antdSpan, 'non-div .ant-select-selector must be captured');
    assert.equal(antdSpan.role, 'combobox');
    assert.equal(antdSpan.placeholder, '请选择字段');

    const antdOpt = snapshot.nodes.find((n) => n.nodeId === 'testid_antd-opt');
    assert.ok(antdOpt?.visible, 'visible AntD option must be captured');
    assert.equal(antdOpt.role, 'option');

    const antdHidden = snapshot.nodes.find(
      (n) => n.nodeId === 'testid_antd-hidden-opt',
    );
    assert.ok(
      !antdHidden || !antdHidden.visible,
      '.ant-select-dropdown-hidden option must not appear visible',
    );

    const elV2 = snapshot.nodes.find(
      (n) => n.role === 'combobox' && n.value === '告警规则-055',
    );
    assert.ok(elV2, 'el-select-v2__wrapper must be captured');
    assert.equal(elV2.role, 'combobox');
    assert.equal(elV2.value, '告警规则-055');

    const elV2Opt = snapshot.nodes.find(
      (n) => n.role === 'option' && n.text === '告警规则-056',
    );
    assert.ok(
      elV2Opt?.visible,
      'el-select-v2 option inside tooltip popper must stay visible',
    );
    assert.equal(elV2Opt.role, 'option');

    const elSingleTag = snapshot.nodes.find(
      (n) => n.nodeId === 'testid_el-single-tag',
    );
    assert.ok(elSingleTag);
    assert.equal(
      elSingleTag.value,
      '运行中',
      'ordinary .el-tag badge must not misclassify single-select as multi-select',
    );

    // Resolver binds pinned el-select-v2 trigger & option cleanly.
    const resolvedV2 = await resolveTarget(
      page,
      targetFor(snapshot, elV2),
      snapshot,
    );
    assert.equal(resolvedV2.status, 'resolved');
    if (resolvedV2.status === 'resolved')
      await resolvedV2.elementHandle.dispose();

    const resolvedOpt = await resolveTarget(
      page,
      targetFor(snapshot, elV2Opt),
      snapshot,
    );
    assert.equal(resolvedOpt.status, 'resolved');
    if (resolvedOpt.status === 'resolved')
      await resolvedOpt.elementHandle.dispose();
  } finally {
    await session.close();
    await manager.close();
  }
});
