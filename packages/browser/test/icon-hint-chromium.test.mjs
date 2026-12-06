import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { validateContract } from '@localqa/contracts';
import { BrowserManager, ICON_HINT_TOOLTIP_MAX_LENGTH } from '../dist/index.js';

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

const PAGE_114_FIXTURE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>柔性灰度智能监测研判平台 - 工具栏夹具</title>
  <style>
    .fc-toolbar { display: flex; gap: 8px; align-items: center; padding: 12px; }
    .el-button { min-width: 32px; min-height: 32px; padding: 8px; cursor: pointer; }
    .fc-icon-tubiao::before { content: "\\e6c1"; }
    .fc-icon-download::before { content: "\\e63d"; }
    .fc-icon-setting::before { content: "\\e63c"; }
    .svg-icon { width: 16px; height: 16px; }
    .visually-hidden-tip {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
  </style>
</head>
<body>
  <main class="fc-page">
    <div id="toolbar" class="fc-toolbar">
      <button id="a1" class="el-button el-tooltip__trigger" type="button" data-v-4ae8f85d="">
        <span><i class="fc-icon-tubiao" data-v-4ae8f85d=""></i></span>
      </button>
      <button id="a2" class="el-button el-tooltip__trigger" type="button" data-v-4ae8f85d="">
        <span><i class="fc-icon-download" data-v-4ae8f85d=""></i></span>
      </button>
      <button id="v1" class="el-button fc-search-operate-but el-tooltip__trigger" type="button" data-v-32f6d5c8="">
        <span><i class="fc-icon-tubiao" data-v-32f6d5c8=""></i></span>
      </button>
      <button id="v2" class="el-button fc-search-operate-but el-tooltip__trigger" type="button" data-v-32f6d5c8="">
        <span><i class="fc-icon-download" data-v-32f6d5c8=""></i></span>
      </button>
      <span id="v3-wrap" class="el-tooltip__trigger" data-v-3da78e58="">
        <button id="v3" class="el-button fc-search-operate-but el-tooltip__trigger" type="button" data-v-3da78e58="">
          <span><i class="fc-icon-setting" data-v-3da78e58=""></i></span>
        </button>
      </span>
      <button id="upload-svg" class="el-button" type="button">
        <svg class="svg-icon" aria-hidden="true" viewBox="0 0 16 16">
          <use xlink:href="#icon-common-upload"></use>
        </svg>
      </button>
      <button id="named-delete" class="el-button" type="button">
        <i class="fc-icon-delete"></i><span>批量删除</span>
      </button>
      <button id="titled-refresh" class="el-button" type="button" title="刷新列表">
        <i class="el-icon-refresh"></i>
      </button>
    </div>
    <div id="el-popper-container-1024"><!--v-if--></div>
  </main>
  <script>
    (() => {
      const toolbar = document.getElementById('toolbar');
      const popperRoot = document.getElementById('el-popper-container-1024');
      const pageView = {
        type: { name: 'AssetsAndVulnView' },
        vnode: { el: toolbar, props: {} },
        subTree: { el: toolbar },
        props: {},
        parent: null,
      };

      function bindVue3ElTooltip(buttonId, content, opts = {}) {
        const button = document.getElementById(buttonId);
        const triggerHost = opts.triggerId
          ? document.getElementById(opts.triggerId)
          : button;
        const tooltipProps = { content, placement: 'top' };
        const outerTooltip = {
          type: { name: 'ElTooltip' },
          vnode: { el: null, props: tooltipProps },
          subTree: { el: document.createComment('v-if') },
          props: { disabled: false, ...tooltipProps },
          parent: pageView,
        };
        let parentInst = outerTooltip;
        if (opts.triggerId) {
          const wrapOnlyChild = {
            type: { name: 'ElOnlyChild' },
            vnode: { el: triggerHost, props: {} },
            subTree: { el: triggerHost },
            props: {},
            parent: outerTooltip,
          };
          Object.defineProperty(triggerHost, '__vueParentComponent', {
            value: wrapOnlyChild,
            configurable: true,
          });
          parentInst = wrapOnlyChild;
        }
        if (opts.innerPopover) {
          const popover = {
            type: { name: 'ElPopover' },
            vnode: { el: null, props: { trigger: 'click' } },
            subTree: { el: document.createComment('popover') },
            props: { trigger: 'click' },
            parent: parentInst,
          };
          parentInst = {
            type: { name: 'ElTooltip' },
            vnode: { el: null, props: { trigger: 'click', content: '' } },
            subTree: { el: document.createComment('inner-empty') },
            props: { trigger: 'click', content: '', disabled: false },
            parent: popover,
          };
        }
        const elButton = {
          type: { name: 'ElButton' },
          vnode: { el: button, props: { type: 'button' } },
          subTree: { el: button },
          props: { type: 'button' },
          parent: {
            type: { name: 'ElOnlyChild' },
            vnode: { el: button, props: {} },
            subTree: { el: button },
            props: {},
            parent: {
              type: { name: 'ElPopperTrigger' },
              vnode: { el: button, props: {} },
              subTree: { el: button },
              props: {},
              parent: {
                type: { name: 'ElTooltipTrigger' },
                vnode: { el: button, props: {} },
                subTree: { el: button },
                props: {},
                parent: parentInst,
              },
            },
          },
        };
        Object.defineProperty(button, '__vueParentComponent', {
          value: elButton,
          configurable: true,
        });

        // Emulate Element Plus 2.1.x non-persistent hover popper lifecycle
        const ariaId = 'el-id-1024-' + buttonId;
        let popperEl = null;
        triggerHost.addEventListener('mouseenter', () => {
          if (popperEl) return;
          triggerHost.setAttribute('aria-describedby', ariaId);
          popperEl = document.createElement('div');
          popperEl.className = 'el-popper is-light';
          popperEl.setAttribute('role', 'tooltip');
          popperEl.setAttribute('aria-hidden', 'false');
          const textSpan = document.createElement('span');
          textSpan.textContent = content;
          const hiddenSpan = document.createElement('span');
          hiddenSpan.id = ariaId;
          hiddenSpan.setAttribute('role', 'tooltip');
          hiddenSpan.className = 'visually-hidden-tip';
          const arrowSpan = document.createElement('span');
          arrowSpan.className = 'el-popper__arrow';
          arrowSpan.setAttribute('data-popper-arrow', '');
          popperEl.append(textSpan, hiddenSpan, arrowSpan);
          popperRoot.appendChild(popperEl);
        });
        triggerHost.addEventListener('mouseleave', () => {
          triggerHost.removeAttribute('aria-describedby');
          if (popperEl) {
            popperEl.remove();
            popperEl = null;
          }
        });
      }

      bindVue3ElTooltip('a1', '已知资产导入');
      bindVue3ElTooltip('a2', '生成报表');
      bindVue3ElTooltip('v1', '漏洞结果导入');
      bindVue3ElTooltip('v2', '漏洞导出');
      bindVue3ElTooltip('v3', '字段显示设置', {
        triggerId: 'v3-wrap',
        innerPopover: true,
      });
    })();
  </script>
</body>
</html>`;

test('114 Element Plus toolbar icon buttons expose pre-hover component hints and upgrade to aria-describedby on hover without polluting SnapshotNode.name', async () => {
  const fixture = await listenHtml(PAGE_114_FIXTURE);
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
      args: { url: `${fixture.origin}/assets` },
    });
    assert.equal(nav.status, 'succeeded', JSON.stringify(nav.reasonCode));

    const initial = await session.getSnapshot({ forceFresh: true });
    assert.equal(validateContract('BrowserSnapshot', initial).success, true);

    const buttons = initial.nodes.filter((n) => n.role === 'button');
    assert.equal(buttons.length, 8);
    const nameless = buttons.slice(0, 6);
    for (const node of nameless) {
      assert.match(node.name, /^button_\d+$/);
      assert.equal(node.text, '');
      assert.equal(node.activationLabel, undefined);
      assert.ok(
        node.iconHint,
        'icon hint is stored on the validated SnapshotNode',
      );
    }

    assert.deepEqual(
      nameless.map((n) => n.iconHint),
      [
        { text: '已知资产导入', source: 'component' },
        { text: '生成报表', source: 'component' },
        { text: '漏洞结果导入', source: 'component' },
        { text: '漏洞导出', source: 'component' },
        { text: '字段显示设置', source: 'component' },
        { text: 'common-upload', source: 'icon-token' },
      ],
    );
    assert.equal(buttons[6].iconHint, undefined);
    assert.equal(buttons[7].iconHint, undefined);

    // Hover #A1: dynamic Element Plus `.el-popper` mounts with empty `el-id-*` span
    const hoverA1 = await session.executeTool({
      name: 'hover',
      args: { target: targetFor(initial, nameless[0]) },
    });
    assert.equal(hoverA1.status, 'succeeded');
    const a1AfterHover = hoverA1.data.nodes.filter(
      (n) => n.role === 'button',
    )[0];
    assert.deepEqual(a1AfterHover.iconHint, {
      text: '已知资产导入',
      source: 'aria',
    });

    // Hover #V3: pointer leaves #A1 (unmounting #A1's popper) and mounts #V3's
    // `aria-describedby` on the outer `<span id="v3-wrap" class="el-tooltip__trigger">`
    const v3InPrev = hoverA1.data.nodes.filter((n) => n.role === 'button')[4];
    const hoverV3 = await session.executeTool({
      name: 'hover',
      args: { target: targetFor(hoverA1.data, v3InPrev) },
    });
    assert.equal(hoverV3.status, 'succeeded');
    const postV3Buttons = hoverV3.data.nodes.filter((n) => n.role === 'button');
    assert.deepEqual(postV3Buttons[0].iconHint, {
      text: '已知资产导入',
      source: 'component',
    });
    assert.deepEqual(postV3Buttons[4].iconHint, {
      text: '字段显示设置',
      source: 'aria',
    });
  } finally {
    await session?.close();
    await manager.close();
    await fixture.close();
  }
});

test('Chromium snapshot enforces sensitive control exclusion, remembered secret redaction, PUA glyph filtering, and 120-char truncation', async () => {
  const rememberedSecret = 'duorole-session-secret-7788';
  const longTooltip = `${'导出详细漏洞清单🚀'.repeat(18)} 尾部裁剪文本`;
  const html = `<!doctype html>
  <html lang="zh-CN"><body>
    <main>
      <div data-sensitive="true">
        <button id="priv-btn" type="button" aria-describedby="tip-priv"><i class="fc-icon-setting"></i></button>
      </div>
      <button id="secret-echo" type="button" aria-describedby="tip-echo"><i class="fc-icon-tubiao">&#xe6c1;</i></button>
      <button id="long-btn" type="button" aria-describedby="tip-long"><i class="fc-icon-download"></i></button>
      <div id="tip-priv" role="tooltip" style="display:none">敏感区域按钮</div>
      <div id="tip-echo" role="tooltip" style="display:none">当前账号 ${rememberedSecret} 访问令牌: sk-live-999</div>
      <div id="tip-long" role="tooltip" style="display:none">${longTooltip}</div>
    </main>
  </body></html>`;

  const fixture = await listenHtml(html);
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
    session.rememberAuthenticationValue(rememberedSecret);
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${fixture.origin}/privacy` },
    });
    assert.equal(nav.status, 'succeeded');

    const snapshot = await session.getSnapshot({ forceFresh: true });
    const buttons = snapshot.nodes.filter((n) => n.role === 'button');
    assert.equal(buttons.length, 3);

    // 1. Inside `[data-sensitive="true"]` -> completely excluded
    assert.equal(buttons[0].iconHint, undefined);

    // 2. PUA glyph in button text still treated as nameless; remembered secret
    // and `访问令牌: ...` assignment are both redacted
    const echoHint = buttons[1].iconHint;
    assert.equal(echoHint?.source, 'aria');
    assert.ok(!echoHint?.text.includes(rememberedSecret));
    assert.ok(!echoHint?.text.includes('sk-live-999'));
    assert.match(echoHint?.text ?? '', /\[redacted\]/u);

    // 3. Long tooltip with surrogate-pair Emoji is clipped at 120 code points
    const longHint = buttons[2].iconHint;
    assert.ok(longHint);
    assert.equal(
      Array.from(longHint.text).length,
      ICON_HINT_TOOLTIP_MAX_LENGTH,
    );
    assert.equal(longHint.text.isWellFormed(), true);

    assert.ok(JSON.stringify(snapshot).includes('iconHint'));
    assert.ok(!JSON.stringify(snapshot).includes(rememberedSecret));
  } finally {
    await session?.close();
    await manager.close();
    await fixture.close();
  }
});

test('Element Plus persistent el-popover never preempts outer ElTooltip component hint, and nameless el-pagination btn-prev/btn-next emit component hints', async () => {
  const html = `<!doctype html>
  <html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <style>
      .toolbar, .el-pagination { display: flex; gap: 8px; align-items: center; padding: 12px; }
      .el-button, .btn-prev, .btn-next { min-width: 32px; min-height: 32px; padding: 6px; }
      .fc-icon-setting::before { content: "\\e63c"; }
      .el-icon svg { width: 14px; height: 14px; }
    </style>
  </head>
  <body>
    <main>
      <div id="toolbar" class="toolbar">
        <button id="col-dialog" type="button" class="el-button el-tooltip__trigger" aria-describedby="el-id-popover-dialog">
          <span><i class="fc-icon-setting"></i></span>
        </button>
        <button id="col-legacy" type="button" class="el-button el-tooltip__trigger" aria-describedby="el-id-popover-legacy">
          <span><i class="fc-icon-setting"></i></span>
        </button>
        <button id="popover-only" type="button" class="el-button" aria-describedby="el-id-popover-standalone">
          <span><svg viewBox="0 0 16 16" width="14" height="14"><path d="M2 2h12v12H2z"></path></svg></span>
        </button>
      </div>

      <div class="el-pagination is-background">
        <button type="button" class="btn-prev is-first" disabled aria-disabled="true">
          <i class="el-icon"><svg viewBox="0 0 1024 1024"><path d="M609.4 824.6L296.8 512l312.6-312.6"></path></svg></i>
        </button>
        <ul class="el-pager">
          <li class="number is-active" tabindex="0">1</li>
          <li class="number" tabindex="0">2</li>
        </ul>
        <button type="button" class="btn-next is-last">
          <i class="el-icon"><svg viewBox="0 0 1024 1024"><path d="M340.8 199.4L653.4 512 340.8 824.6"></path></svg></i>
        </button>
        <button type="button" class="btn-next">下一页</button>
      </div>

      <div id="el-popper-container-2048">
        <div id="el-id-popover-dialog" class="el-popper is-light el-popover" role="dialog" aria-hidden="true" style="display:none">
          <div class="el-popover__title">列设置</div>
          <label><input type="checkbox" checked>资产名称</label>
          <label><input type="checkbox" checked>IP地址</label>
          <button type="button">确定</button>
        </div>
        <div id="el-id-popover-legacy" class="el-popper is-light el-popover" role="tooltip" aria-hidden="true" style="display:none">
          <div class="el-popover__title">列设置</div>
          <span>漏洞等级 发现时间 处置状态</span>
        </div>
        <div id="el-id-popover-standalone" class="el-popper is-light el-popover" role="dialog" aria-hidden="true" style="display:none">
          <div>高级筛选表单整块文本</div>
        </div>
      </div>
    </main>
    <script>
      (() => {
        const toolbar = document.getElementById('toolbar');
        const rootInst = {
          type: { name: 'AssetListView' },
          vnode: { el: toolbar, props: {} },
          subTree: { el: toolbar },
          props: {},
          parent: null,
        };
        function attachDualTooltipPopover(id, tooltipContent) {
          const btn = document.getElementById(id);
          const outerTooltip = {
            type: { name: 'ElTooltip' },
            vnode: { el: null, props: { content: tooltipContent } },
            subTree: { el: document.createComment('outer-tooltip') },
            props: { content: tooltipContent, disabled: false },
            parent: rootInst,
          };
          const innerPopover = {
            type: { name: 'ElPopover' },
            vnode: { el: null, props: { trigger: 'click' } },
            subTree: { el: document.createComment('inner-popover') },
            props: { trigger: 'click' },
            parent: outerTooltip,
          };
          const innerTooltip = {
            type: { name: 'ElTooltip' },
            vnode: { el: null, props: { trigger: 'click', content: '' } },
            subTree: { el: document.createComment('inner-empty') },
            props: { trigger: 'click', content: '', disabled: false },
            parent: innerPopover,
          };
          Object.defineProperty(btn, '__vueParentComponent', {
            value: {
              type: { name: 'ElButton' },
              vnode: { el: btn, props: {} },
              subTree: { el: btn },
              props: {},
              parent: innerTooltip,
            },
            configurable: true,
          });
        }
        attachDualTooltipPopover('col-dialog', '字段显示设置');
        attachDualTooltipPopover('col-legacy', '字段显示设置');
      })();
    </script>
  </body>
  </html>`;

  const fixture = await listenHtml(html);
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
      args: { url: `${fixture.origin}/popover-pager` },
    });
    assert.equal(nav.status, 'succeeded');

    const snapshot = await session.getSnapshot({ forceFresh: true });
    assert.equal(validateContract('BrowserSnapshot', snapshot).success, true);

    const buttons = snapshot.nodes.filter((n) => n.role === 'button');
    // 3 toolbar buttons + 3 pagination buttons ( popover internal button is display:none -> visible:false )
    const visibleButtons = buttons.filter((n) => n.visible);
    assert.equal(visibleButtons.length, 6);

    // 1. Dual ElTooltip + ElPopover (both role="dialog" and legacy role="tooltip" .el-popover)
    // take outer ElTooltip's component hint instead of sucking Popover column list.
    assert.deepEqual(visibleButtons[0].iconHint, {
      text: '字段显示设置',
      source: 'component',
    });
    assert.deepEqual(visibleButtons[1].iconHint, {
      text: '字段显示设置',
      source: 'component',
    });
    // Standalone popover button without ElTooltip must not absorb Popover text.
    assert.equal(visibleButtons[2].iconHint, undefined);

    // 2. Pagination nameless btn-prev / btn-next emit clear component hints, while named button stays untouched.
    assert.equal(visibleButtons[3].enabled, false);
    assert.deepEqual(visibleButtons[3].iconHint, {
      text: '上一页',
      source: 'component',
    });
    assert.equal(visibleButtons[4].enabled, true);
    assert.deepEqual(visibleButtons[4].iconHint, {
      text: '下一页',
      source: 'component',
    });
    assert.equal(visibleButtons[5].text, '下一页');
    assert.equal(visibleButtons[5].iconHint, undefined);
  } finally {
    await session?.close();
    await manager.close();
    await fixture.close();
  }
});
