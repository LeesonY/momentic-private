/* global window */
// Real Chromium tests for P23:
// - #7: pre-dispatch select_option rejections do not bump stateVersion (next click
//   with original snapshotId has 0 VERSION_CONFLICT); post-dispatch failures
//   (OPTION_NOT_FOUND / ACTION_TIMEOUT) re-capture and return fresh snapshot.
// - #10A: el-cascader step-by-step selection echoes selected: true (.in-active-path,
//   .in-checked-path, embedded checked radio/checkbox).
// - #10B: active modal overlays (.el-overlay + .el-dialog, native dialog.showModal(),
//   [aria-modal="true"]) suppress background controls while preserving modal controls
//   and higher-layer teleported poppers; closing the modal restores background controls.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const SELECT_AND_CASCADER_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  body { font-family: sans-serif; padding: 16px; }
  .row { margin-bottom: 16px; }
  .el-select, .el-cascader { display: inline-block; position: relative; width: 220px; cursor: pointer; }
  .el-select__wrapper, .select-trigger { display: flex; align-items: center; min-height: 32px; padding: 2px 10px; border: 1px solid #dcdfe6; background: #fff; }
  .el-input { display: inline-flex; width: 100%; }
  .el-input__inner { width: 100%; height: 28px; border: none; outline: none; background: transparent; cursor: pointer; }
  .el-popper { position: fixed; z-index: 2040; background: #fff; border: 1px solid #e4e7ed; box-shadow: 0 2px 12px rgba(0,0,0,0.12); }
  .el-select-dropdown__list, .el-cascader-menu__list { list-style: none; margin: 0; padding: 4px 0; min-width: 160px; }
  .el-select-dropdown__item, .el-cascader-node { display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px; cursor: pointer; }
  .el-cascader-panel { display: flex; }
  .el-cascader-menu { border-right: 1px solid #e4e7ed; }
  .el-cascader-node.in-active-path,
  .el-cascader-node.in-checked-path,
  .el-cascader-node.is-active { color: #409eff; font-weight: 600; }
  #blocker-overlay { position: fixed; inset: 0; z-index: 9999; background: rgba(0,0,0,0.05); }
</style></head><body>
<main>
  <!-- 1. 3-level el-cascader -->
  <div class="row">
    <div class="el-cascader" id="cas-root" data-testid="cas-trigger">
      <div class="el-input"><input id="cas-input" class="el-input__inner" type="text" readonly placeholder="请选择业务分类" value=""></div>
    </div>
    <span id="cas-result" data-testid="cas-result">未选择</span>
  </div>

  <!-- 2. Radio (checkStrictly) & Checkbox (multiple) el-cascader -->
  <div class="row">
    <div class="el-cascader" id="cas-check-root" data-testid="cas-check-trigger">
      <div class="el-input"><input id="cas-check-input" class="el-input__inner" type="text" readonly placeholder="请选择多维标签" value=""></div>
    </div>
  </div>

  <!-- 3. Single-select el-select (normal + missing + timeout-blocked option) -->
  <div class="row">
    <div class="el-select" id="ep-single">
      <div class="select-trigger" data-testid="ep-single-trigger">
        <div class="el-input"><input id="ep-single-input" class="el-input__inner" type="text" readonly placeholder="请选择状态" value=""></div>
      </div>
    </div>
    <button type="button" id="next-btn" data-testid="next-btn">后续合法按钮</button>
  </div>

  <!-- 4. Already-expanded standalone option (for testing SELECT_TARGET_UNSUPPORTED on role="option") -->
  <div class="row">
    <ul role="listbox" style="list-style:none;padding:0;margin:0">
      <li role="option" data-testid="standalone-option" style="height:28px;cursor:pointer">独立选项</li>
    </ul>
  </div>
</main>

<div id="cas-popper" class="el-popper el-cascader__dropdown" role="tooltip" aria-hidden="true" style="display:none;top:240px;left:16px">
  <div class="el-cascader-panel" id="cas-panel"></div>
</div>

<div id="cas-check-popper" class="el-popper el-cascader__dropdown" role="tooltip" aria-hidden="true" style="display:none;top:240px;left:420px">
  <div class="el-cascader-panel" id="cas-check-panel"></div>
</div>

<div id="ep-single-popper" class="el-popper el-select__popper" role="tooltip" aria-hidden="true" style="display:none;top:240px;left:16px">
  <div class="el-select-dropdown">
    <ul class="el-select-dropdown__list">
      <li class="el-select-dropdown__item"><span>运行中</span></li>
      <li class="el-select-dropdown__item" id="blocked-option"><span>超时阻断项</span></li>
    </ul>
  </div>
</div>

<div id="blocker-overlay" style="display:none"></div>

<script>
  window.state = {
    casOpened: 0,
    singleOpened: 0,
    nextClicks: 0,
    standaloneOptionClicks: 0,
    blockOnSingleOpen: false,
  };

  document.getElementById('next-btn').addEventListener('click', () => {
    window.state.nextClicks++;
  });
  document.querySelector('[data-testid="standalone-option"]').addEventListener('click', () => {
    window.state.standaloneOptionClicks++;
  });

  // 1. 3-level el-cascader
  const TREE = [
    {
      value: 'secops',
      label: '安全运营',
      children: [
        {
          value: 'detect',
          label: '威胁检测',
          children: [
            { value: 'triage', label: '告警研判' },
            { value: 'pcap', label: '流量回溯' },
          ],
        },
        {
          value: 'vuln',
          label: '漏洞治理',
          children: [{ value: 'host', label: '主机漏洞' }],
        },
      ],
    },
    {
      value: 'platform',
      label: '平台能力',
      children: [
        {
          value: 'qa',
          label: '自动化测试',
          children: [{ value: 'replay', label: '回归回放' }],
        },
      ],
    },
  ];
  let activePath = [];
  let committedPath = [];
  const casPopper = document.getElementById('cas-popper');
  const casPanel = document.getElementById('cas-panel');
  const casInput = document.getElementById('cas-input');
  const casResult = document.getElementById('cas-result');

  function renderCascader() {
    casPanel.innerHTML = '';
    const levels = [TREE];
    let cursor = TREE;
    for (const item of activePath) {
      const found = cursor.find((c) => c.value === item.value);
      if (found && found.children) {
        levels.push(found.children);
        cursor = found.children;
      } else break;
    }
    levels.forEach((items, depth) => {
      const menu = document.createElement('div');
      menu.className = 'el-cascader-menu';
      const ul = document.createElement('ul');
      ul.className = 'el-cascader-menu__list';
      items.forEach((item) => {
        const li = document.createElement('li');
        const isLeaf = !item.children || item.children.length === 0;
        const onPath =
          activePath[depth]?.value === item.value ||
          committedPath[depth]?.value === item.value;
        li.className =
          'el-cascader-node' +
          (onPath ? (isLeaf ? ' is-active' : ' in-active-path') : '');
        li.setAttribute('role', 'menuitem');
        li.setAttribute('tabindex', '-1');
        const span = document.createElement('span');
        span.className = 'el-cascader-node__label';
        span.textContent = item.label;
        li.appendChild(span);
        li.addEventListener('click', (e) => {
          e.stopPropagation();
          const next = activePath.slice(0, depth);
          next.push(item);
          activePath = next;
          if (isLeaf) {
            committedPath = next.slice();
            const joined = committedPath.map((n) => n.label).join(' / ');
            casInput.value = joined;
            casResult.textContent = joined;
            casPopper.style.display = 'none';
            casPopper.setAttribute('aria-hidden', 'true');
          } else {
            renderCascader();
          }
        });
        ul.appendChild(li);
      });
      menu.appendChild(ul);
      casPanel.appendChild(menu);
    });
  }

  document.getElementById('cas-root').addEventListener('click', () => {
    window.state.casOpened++;
    activePath = committedPath.slice();
    renderCascader();
    casPopper.style.display = 'block';
    casPopper.setAttribute('aria-hidden', 'false');
  });

  // 2. Radio & Checkbox cascader with .in-checked-path
  const casCheckPopper = document.getElementById('cas-check-popper');
  const casCheckPanel = document.getElementById('cas-check-panel');
  let radioChoice = null;
  const checkedBoxes = new Set();

  function renderCheckCascader() {
    casCheckPanel.innerHTML = '';
    const menu1 = document.createElement('div');
    menu1.className = 'el-cascader-menu';
    const ul1 = document.createElement('ul');
    ul1.className = 'el-cascader-menu__list';

    const parentHasChecked = checkedBoxes.size > 0;
    const p1 = document.createElement('li');
    p1.className =
      'el-cascader-node in-active-path' +
      (parentHasChecked ? ' in-checked-path' : '');
    p1.setAttribute('role', 'menuitem');
    p1.setAttribute('data-testid', 'cas-group-sec');
    p1.innerHTML =
      '<label class="el-radio' +
      (radioChoice === 'sec' ? ' is-checked' : '') +
      '" role="radio" aria-checked="' +
      (radioChoice === 'sec' ? 'true' : 'false') +
      '" data-testid="cas-radio-sec-label"><input type="radio" name="cas-r" data-testid="cas-radio-sec"' +
      (radioChoice === 'sec' ? ' checked' : '') +
      '></label><span class="el-cascader-node__label">安全域</span>';
    p1.querySelector('input').addEventListener('change', () => {
      radioChoice = 'sec';
      renderCheckCascader();
    });
    ul1.appendChild(p1);

    const p2 = document.createElement('li');
    p2.className = 'el-cascader-node';
    p2.setAttribute('role', 'menuitem');
    p2.setAttribute('data-testid', 'cas-group-ops');
    p2.innerHTML =
      '<label class="el-radio' +
      (radioChoice === 'ops' ? ' is-checked' : '') +
      '" role="radio" aria-checked="' +
      (radioChoice === 'ops' ? 'true' : 'false') +
      '"><input type="radio" name="cas-r" data-testid="cas-radio-ops"' +
      (radioChoice === 'ops' ? ' checked' : '') +
      '></label><span class="el-cascader-node__label">运维域</span>';
    p2.querySelector('input').addEventListener('change', () => {
      radioChoice = 'ops';
      renderCheckCascader();
    });
    ul1.appendChild(p2);
    menu1.appendChild(ul1);

    const menu2 = document.createElement('div');
    menu2.className = 'el-cascader-menu';
    const ul2 = document.createElement('ul');
    ul2.className = 'el-cascader-menu__list';
    for (const [id, label] of [
      ['leaf-waf', 'WAF策略'],
      ['leaf-ids', 'IDS策略'],
    ]) {
      const isChecked = checkedBoxes.has(id);
      const li = document.createElement('li');
      li.className = 'el-cascader-node';
      li.setAttribute('role', 'menuitem');
      li.setAttribute('data-testid', 'cas-node-' + id);
      li.innerHTML =
        '<label class="el-checkbox' +
        (isChecked ? ' is-checked' : '') +
        '"><input type="checkbox" data-testid="cas-cb-' +
        id +
        '"' +
        (isChecked ? ' checked' : '') +
        '></label><span class="el-cascader-node__label">' +
        label +
        '</span>';
      li.querySelector('input').addEventListener('change', (ev) => {
        if (ev.target.checked) checkedBoxes.add(id);
        else checkedBoxes.delete(id);
        renderCheckCascader();
      });
      ul2.appendChild(li);
    }
    menu2.appendChild(ul2);
    casCheckPanel.appendChild(menu1);
    casCheckPanel.appendChild(menu2);
  }

  document.getElementById('cas-check-root').addEventListener('click', () => {
    casPopper.style.display = 'none';
    casPopper.setAttribute('aria-hidden', 'true');
    renderCheckCascader();
    casCheckPopper.style.display = 'block';
    casCheckPopper.setAttribute('aria-hidden', 'false');
  });

  // 3. Single-select el-select
  const singleRoot = document.getElementById('ep-single');
  const singleTrigger = singleRoot.querySelector('.select-trigger');
  const singleInput = document.getElementById('ep-single-input');
  const singlePopper = document.getElementById('ep-single-popper');
  const blocker = document.getElementById('blocker-overlay');

  singleTrigger.addEventListener('click', () => {
    window.state.singleOpened++;
    singleRoot.querySelector('.el-input').classList.add('is-focus');
    singlePopper.style.display = 'block';
    singlePopper.setAttribute('aria-hidden', 'false');
    singleInput.focus();
    if (window.state.blockOnSingleOpen) {
      blocker.style.display = 'block';
    }
  });
  singleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      singlePopper.style.display = 'none';
      singlePopper.setAttribute('aria-hidden', 'true');
      singleRoot.querySelector('.el-input').classList.remove('is-focus');
      blocker.style.display = 'none';
    }
  });
  singlePopper.addEventListener('click', (e) => {
    const item = e.target.closest('.el-select-dropdown__item');
    if (!item) return;
    singleInput.value = item.innerText.trim();
    singlePopper.style.display = 'none';
    singlePopper.setAttribute('aria-hidden', 'true');
    singleRoot.querySelector('.el-input').classList.remove('is-focus');
  });
</script></body></html>`;

const MODAL_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  body { font-family: sans-serif; padding: 16px; }
  .bg-bar { display: flex; gap: 12px; align-items: center; margin-bottom: 16px; }
  .el-overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); display: flex; align-items: center; justify-content: center; }
  .el-dialog, .el-message-box { background: #fff; padding: 20px; min-width: 340px; border-radius: 6px; box-shadow: 0 4px 20px rgba(0,0,0,0.2); }
  .el-select { display: inline-block; position: relative; width: 200px; cursor: pointer; }
  .el-select__wrapper { display: flex; align-items: center; min-height: 32px; padding: 2px 10px; border: 1px solid #dcdfe6; background: #fff; }
  .el-select__input-wrapper.is-hidden { position: absolute; opacity: 0; pointer-events: none; }
  .el-popper { position: fixed; background: #fff; border: 1px solid #e4e7ed; box-shadow: 0 2px 12px rgba(0,0,0,0.16); }
  .el-select-dropdown__list { list-style: none; margin: 0; padding: 4px 0; min-width: 180px; }
  .el-select-dropdown__item { height: 32px; line-height: 32px; padding: 0 12px; cursor: pointer; }
  .aria-modal-backdrop { position: fixed; inset: 0; z-index: 1499; background: rgba(0,0,0,0.4); }
  .aria-modal-panel { position: fixed; top: 120px; left: 200px; z-index: 1500; background: #fff; padding: 20px; border: 1px solid #ccc; min-width: 300px; }
  .floating-listbox { position: fixed; top: 240px; left: 220px; z-index: 1510; background: #fff; border: 1px solid #999; list-style: none; padding: 4px; margin: 0; }
  .floating-alert { position: fixed; top: 24px; right: 24px; z-index: 1520; background: #fef0f0; color: #f56c6c; padding: 8px 14px; border: 1px solid #fbc4c4; }
  .hover-menu { position: relative; display: inline-block; }
  .hover-submenu { display: none; position: absolute; z-index: 10; top: 100%; left: 0; background: #fff; border: 1px solid #ccc; padding: 6px; }
  .hover-menu:hover .hover-submenu { display: block; }
</style></head><body>
<main>
  <div class="bg-bar">
    <button type="button" id="bg-action" data-testid="bg-action">背景按钮</button>
    <button type="button" id="open-el-modal" data-testid="open-el-modal">打开 Element 弹窗</button>
    <button type="button" id="open-native-modal" data-testid="open-native-modal">打开原生模态 Dialog</button>
    <button type="button" id="open-aria-modal" data-testid="open-aria-modal">打开 ARIA 模态框</button>
    <button type="button" id="open-non-modal" data-testid="open-non-modal">打开非模态 Dialog</button>
    <div class="hover-menu">
      <button type="button" data-testid="hover-trigger">更多操作</button>
      <div class="hover-submenu">
        <button type="button" data-testid="hover-export">导出报表</button>
      </div>
    </div>
  </div>
  <nav>
    <ul role="menu" style="list-style:none;padding:0;margin:0">
      <li role="menuitem" data-testid="bg-sidebar-menu">侧边导航项</li>
    </ul>
  </nav>
</main>

<!-- Pre-existing lower z-index dropdown behind modal -->
<div class="el-popper el-select__popper" id="bg-lower-popper" style="z-index: 1200; top: 90px; left: 520px;">
  <div class="el-select-dropdown">
    <ul class="el-select-dropdown__list">
      <li class="el-select-dropdown__item" data-testid="bg-lower-opt"><span>旧背景浮层项</span></li>
    </ul>
  </div>
</div>

<!-- 1. Element Plus .el-overlay + .el-dialog -->
<div class="el-overlay" id="el-modal-overlay" style="z-index: 2015; display: none;">
  <div class="el-overlay-dialog" role="dialog" aria-modal="true" aria-label="生成报表">
    <div class="el-dialog">
      <h2>生成报表</h2>
      <input type="text" id="modal-report-name" data-testid="modal-input" placeholder="报表名称">
      <div class="el-select" id="modal-el-select">
        <div class="el-select__wrapper" tabindex="-1" data-testid="modal-select">
          <div class="el-select__selection">
            <div class="el-select__selected-item el-select__input-wrapper is-hidden">
              <input type="text" class="el-select__input" role="combobox" readonly aria-label="报表格式" aria-controls="modal-select-list" aria-expanded="false">
            </div>
            <div class="el-select__selected-item el-select__placeholder is-transparent"><span>请选择格式</span></div>
          </div>
        </div>
      </div>
      <div style="margin-top:12px">
        <button type="button" id="open-nested-confirm" data-testid="open-nested-confirm">二次确认</button>
        <button type="button" id="modal-close" data-testid="modal-close">关闭弹窗</button>
      </div>
    </div>
  </div>
</div>

<!-- Stacked Element Plus message-box (z-index 2020 > 2015) -->
<div class="el-overlay is-message-box" id="el-nested-overlay" style="z-index: 2020; display: none;">
  <div class="el-message-box" role="dialog" aria-modal="true" aria-label="确认提示">
    <p>确定继续预览报表？</p>
    <button type="button" id="nested-ok" data-testid="nested-ok">确定继续</button>
  </div>
</div>

<!-- Teleported popper for modal's el-select (z-index 2016 >= 2015) -->
<div id="el-popper-container-modal">
  <div class="el-popper el-select__popper" id="modal-select-popper" role="tooltip" aria-hidden="true" style="z-index: 2016; display: none; top: 300px; left: 260px;">
    <div class="el-select-dropdown">
      <ul id="modal-select-list" class="el-select-dropdown__list" role="listbox">
        <li class="el-select-dropdown__item" role="option" data-testid="modal-opt-pdf"><span>PDF 报表</span></li>
        <li class="el-select-dropdown__item" role="option" data-testid="modal-opt-xlsx"><span>Excel 报表</span></li>
      </ul>
    </div>
  </div>
</div>

<!-- 2. Native <dialog> (modal via showModal() vs non-modal via show()) -->
<dialog id="native-modal-dlg" aria-label="原生确认框">
  <h2>原生模态对话框</h2>
  <button type="button" id="native-modal-ok" data-testid="native-modal-ok">原生确定</button>
  <button type="button" id="native-modal-close" data-testid="native-modal-close">关闭原生弹窗</button>
</dialog>

<dialog id="native-non-modal-dlg" aria-label="非模态提示框">
  <p>非模态浮窗</p>
  <button type="button" id="non-modal-close" data-testid="non-modal-close">关闭非模态</button>
</dialog>

<!-- 3. Standalone [aria-modal="true"] dialog + higher teleported listbox & alert -->
<div class="aria-modal-backdrop" id="aria-backdrop" style="display:none"></div>
<div class="aria-modal-panel" id="aria-modal" role="dialog" aria-modal="true" aria-label="独立模态框" style="display:none">
  <h2>独立 ARIA 模态</h2>
  <button type="button" id="aria-open-list" data-testid="aria-open-list">展开列表</button>
  <button type="button" id="aria-close" data-testid="aria-close">关闭 ARIA 模态</button>
</div>
<ul class="floating-listbox" id="aria-listbox" role="listbox" style="display:none">
  <li role="option" data-testid="aria-list-opt" style="height:28px;cursor:pointer">独立选项 A</li>
</ul>
<div class="floating-alert" id="aria-alert" role="alert" data-testid="aria-alert" style="display:none">校验提醒</div>

<script>
  window.modalState = {
    bgClicks: 0,
    modalSelectPicked: '',
    nestedConfirmed: 0,
    nativeModalConfirmed: 0,
    ariaOptionClicks: 0,
  };

  document.getElementById('bg-action').addEventListener('click', () => {
    window.modalState.bgClicks++;
  });

  // 1. Element Plus overlay + modal select
  const elOverlay = document.getElementById('el-modal-overlay');
  const modalSelectWrapper = document.querySelector('[data-testid="modal-select"]');
  const modalSelectInput = modalSelectWrapper.querySelector('input.el-select__input');
  const modalSelectDisplay = modalSelectWrapper.querySelector('.el-select__placeholder');
  const modalSelectPopper = document.getElementById('modal-select-popper');
  const nestedOverlay = document.getElementById('el-nested-overlay');

  document.getElementById('open-el-modal').addEventListener('click', () => {
    elOverlay.style.display = 'flex';
  });
  document.getElementById('modal-close').addEventListener('click', () => {
    modalSelectPopper.style.display = 'none';
    modalSelectPopper.setAttribute('aria-hidden', 'true');
    elOverlay.style.display = 'none';
  });
  modalSelectWrapper.addEventListener('click', () => {
    const open = modalSelectPopper.style.display === 'none';
    modalSelectPopper.style.display = open ? 'block' : 'none';
    modalSelectPopper.setAttribute('aria-hidden', open ? 'false' : 'true');
    modalSelectInput.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  modalSelectPopper.addEventListener('click', (e) => {
    const item = e.target.closest('.el-select-dropdown__item');
    if (!item) return;
    const label = item.innerText.trim();
    window.modalState.modalSelectPicked = label;
    modalSelectDisplay.classList.remove('is-transparent');
    modalSelectDisplay.innerHTML = '<span>' + label + '</span>';
    modalSelectPopper.style.display = 'none';
    modalSelectPopper.setAttribute('aria-hidden', 'true');
    modalSelectInput.setAttribute('aria-expanded', 'false');
  });
  document.getElementById('open-nested-confirm').addEventListener('click', () => {
    nestedOverlay.style.display = 'flex';
  });
  document.getElementById('nested-ok').addEventListener('click', () => {
    window.modalState.nestedConfirmed++;
    nestedOverlay.style.display = 'none';
  });

  // 2. Native <dialog>
  const nativeModal = document.getElementById('native-modal-dlg');
  const nativeNonModal = document.getElementById('native-non-modal-dlg');
  document.getElementById('open-native-modal').addEventListener('click', () => {
    nativeModal.showModal();
  });
  document.getElementById('native-modal-ok').addEventListener('click', () => {
    window.modalState.nativeModalConfirmed++;
  });
  document.getElementById('native-modal-close').addEventListener('click', () => {
    nativeModal.close();
  });
  document.getElementById('open-non-modal').addEventListener('click', () => {
    nativeNonModal.show();
  });
  document.getElementById('non-modal-close').addEventListener('click', () => {
    nativeNonModal.close();
  });

  // 3. Standalone aria-modal
  const ariaBackdrop = document.getElementById('aria-backdrop');
  const ariaModal = document.getElementById('aria-modal');
  const ariaListbox = document.getElementById('aria-listbox');
  const ariaAlert = document.getElementById('aria-alert');
  document.getElementById('open-aria-modal').addEventListener('click', () => {
    ariaBackdrop.style.display = 'block';
    ariaModal.style.display = 'block';
    ariaAlert.style.display = 'block';
  });
  document.getElementById('aria-open-list').addEventListener('click', () => {
    ariaListbox.style.display = 'block';
  });
  document.querySelector('[data-testid="aria-list-opt"]').addEventListener('click', () => {
    window.modalState.ariaOptionClicks++;
    ariaListbox.style.display = 'none';
  });
  document.getElementById('aria-close').addEventListener('click', () => {
    ariaListbox.style.display = 'none';
    ariaAlert.style.display = 'none';
    ariaModal.style.display = 'none';
    ariaBackdrop.style.display = 'none';
  });
</script></body></html>`;

// aria-modal="true" alone does not block the page: antd keeps it on
// mask={false} drawers and Element Plus on modal-penetrable dialogs.
const ARIA_NON_BLOCKING_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  body { font-family: sans-serif; padding: 16px; }
  .drawer-root { position: fixed; inset: 0; z-index: 1000; pointer-events: none; }
  .drawer-panel { position: absolute; top: 0; right: 0; bottom: 0; width: 280px; background: #fff; border-left: 1px solid #ccc; pointer-events: auto; padding: 16px; }
  .drawer-mask { position: absolute; inset: 0; background: rgba(0,0,0,0.45); pointer-events: auto; }
  .penetrable { position: fixed; inset: 0; z-index: 2000; pointer-events: none; }
  .penetrable .el-overlay-dialog { position: fixed; inset: 0; pointer-events: none; display: flex; justify-content: center; align-items: flex-start; padding-top: 160px; }
  .penetrable .el-dialog { pointer-events: auto; background: #fff; border: 1px solid #ccc; padding: 16px; width: 260px; }
</style></head><body>
<main><button type="button" data-testid="bg-action">背景按钮</button></main>
<div class="drawer-root" id="drawer" style="display:none">
  <div class="drawer-mask" id="drawer-mask" style="display:none"></div>
  <div class="drawer-panel" role="dialog" aria-modal="true" aria-label="抽屉">
    <button type="button" data-testid="drawer-action">抽屉按钮</button>
  </div>
</div>
<div class="penetrable" id="penetrable" style="display:none">
  <div class="el-overlay-dialog" role="dialog" aria-modal="true" aria-label="可穿透弹窗">
    <div class="el-dialog"><button type="button" data-testid="pen-action">弹窗按钮</button></div>
  </div>
</div>
<script>
  window.bgClicks = 0;
  document.querySelector('[data-testid="bg-action"]').addEventListener('click', () => { window.bgClicks++; });
  window.show = (kind) => {
    document.getElementById('drawer').style.display = kind.startsWith('drawer') ? 'block' : 'none';
    document.getElementById('drawer-mask').style.display = kind === 'drawer-mask' ? 'block' : 'none';
    document.getElementById('penetrable').style.display = kind === 'penetrable' ? 'block' : 'none';
  };
</script></body></html>`;

const MODAL_LIST_D1_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  body { font-family: sans-serif; padding: 16px; }
  table { border-collapse: collapse; width: 640px; margin-bottom: 12px; }
  th, td { border: 1px solid #dcdfe6; padding: 6px 10px; text-align: left; }
  .el-overlay { position: fixed; inset: 0; z-index: 2015; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; }
  .el-dialog { background: #fff; padding: 20px; min-width: 340px; border-radius: 6px; }
  .aria-mask { position: fixed; inset: 0; z-index: 1500; background: rgba(0,0,0,0.4); }
  .aria-dialog { position: fixed; top: 120px; left: 200px; z-index: 1501; background: #fff; padding: 20px; border: 1px solid #ccc; min-width: 300px; }
</style></head><body>
<main>
  <table class="order-table">
    <thead><tr><th>订单编号</th><th>状态</th><th>操作</th></tr></thead>
    <tbody>
      <tr>
        <td>订单-A001</td>
        <td><div class="cell">待付款</div></td>
        <td>
          <button type="button" id="row-open-1" data-testid="row-open-1">查看详情1</button>
          <a href="#order-1" data-testid="row-link-1">明细1</a>
        </td>
      </tr>
      <tr>
        <td>订单-A002</td>
        <td><div class="cell">已发货</div></td>
        <td>
          <button type="button" id="row-view-2" data-testid="row-view-2">查看详情2</button>
        </td>
      </tr>
    </tbody>
  </table>
  <p>共 2 条订单记录</p>
  <div role="status">列表数据实时同步中</div>
  <div>
    <button type="button" id="open-native-d1" data-testid="open-native-d1">打开原生预览框</button>
    <button type="button" id="open-aria-d1" data-testid="open-aria-d1">打开遮罩预览框</button>
  </div>
</main>

<div class="el-overlay" id="d1-el-overlay" style="display:none">
  <div class="el-dialog" role="dialog" aria-modal="true" aria-label="订单详情预览">
    <p>正在预览订单-A001 的基础信息</p>
    <button type="button" id="d1-el-close" data-testid="d1-el-close">关闭弹窗</button>
  </div>
</div>

<dialog id="d1-native-dlg" aria-label="原生预览框">
  <p>原生框正在预览订单-A001</p>
  <button type="button" id="d1-native-close" data-testid="d1-native-close">关闭原生框</button>
</dialog>

<div class="aria-mask" id="d1-aria-mask" style="display:none"></div>
<div class="aria-dialog" id="d1-aria-dlg" role="dialog" aria-modal="true" aria-label="遮罩预览框" style="display:none">
  <p>遮罩框正在预览订单-A001</p>
  <button type="button" id="d1-aria-close" data-testid="d1-aria-close">关闭遮罩框</button>
</div>

<script>
  window.d1State = { row2Clicks: 0 };
  const elOverlay = document.getElementById('d1-el-overlay');
  const nativeDlg = document.getElementById('d1-native-dlg');
  const ariaMask = document.getElementById('d1-aria-mask');
  const ariaDlg = document.getElementById('d1-aria-dlg');
  document.getElementById('row-open-1').addEventListener('click', () => {
    elOverlay.style.display = 'flex';
  });
  document.getElementById('row-view-2').addEventListener('click', () => {
    window.d1State.row2Clicks++;
  });
  document.getElementById('d1-el-close').addEventListener('click', () => {
    elOverlay.style.display = 'none';
  });
  document.getElementById('open-native-d1').addEventListener('click', () => {
    nativeDlg.showModal();
  });
  document.getElementById('d1-native-close').addEventListener('click', () => {
    nativeDlg.close();
  });
  document.getElementById('open-aria-d1').addEventListener('click', () => {
    ariaMask.style.display = 'block';
    ariaDlg.style.display = 'block';
  });
  document.getElementById('d1-aria-close').addEventListener('click', () => {
    ariaDlg.style.display = 'none';
    ariaMask.style.display = 'none';
  });
</script></body></html>`;

async function host(t) {
  const routes = new Map([
    ['/select-cascader', SELECT_AND_CASCADER_PAGE],
    ['/modal', MODAL_PAGE],
    ['/aria-non-blocking', ARIA_NON_BLOCKING_PAGE],
    ['/modal-list-d1', MODAL_LIST_D1_PAGE],
  ]);
  const server = createServer((req, res) => {
    const html = routes.get(req.url);
    if (!html) return res.writeHead(404).end();
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function withSession(manager, origin, route, run) {
  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
    mode: 'non_submitting',
  });
  try {
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${origin}${route}` },
    });
    assert.equal(nav.status, 'succeeded');
    await run(session, nav.data);
  } finally {
    await session.close();
  }
}

function targetOf(snapshot, node) {
  assert.ok(node, 'expected target node in snapshot');
  return {
    pageId: snapshot.pageId,
    frameId: node.frameId,
    snapshotId: snapshot.snapshotId,
    nodeId: node.nodeId,
  };
}

test('Chromium P23 #7: select_option pre-dispatch rejection keeps stateVersion so immediate click with original snapshotId has 0 VERSION_CONFLICT; post-dispatch failures return fresh snapshot', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/select-cascader',
    async (session, initial) => {
      // 1. Pre-dispatch SELECT_TARGET_UNSUPPORTED on el-cascader
      const casNode = initial.nodes.find(
        (n) => n.nodeId === 'testid_cas-trigger',
      );
      assert.ok(casNode?.visible);
      const refusedCas = await session.executeTool({
        name: 'select_option',
        args: { value: '安全运营', target: targetOf(initial, casNode) },
      });
      assert.equal(refusedCas.status, 'failed');
      assert.equal(refusedCas.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
      assert.equal(refusedCas.data.snapshot.snapshotId, initial.snapshotId);
      assert.equal(refusedCas.data.snapshot.stateVersion, initial.stateVersion);
      assert.equal(
        (await session.getSnapshot()).stateVersion,
        initial.stateVersion,
      );

      // Immediately click using the ORIGINAL pre-refusal snapshotId -> 0 VERSION_CONFLICT!
      const nextBtn = initial.nodes.find((n) => n.nodeId === 'testid_next-btn');
      const clickAfterRefusal = await session.executeTool({
        name: 'click',
        args: { target: targetOf(initial, nextBtn) },
      });
      assert.equal(
        clickAfterRefusal.status,
        'succeeded',
        `expected immediate click after SELECT_TARGET_UNSUPPORTED to succeed, got ${clickAfterRefusal.reasonCode}`,
      );
      assert.equal(
        await session.getPage().evaluate(() => window.state.nextClicks),
        1,
      );

      // 2. Pre-dispatch SELECT_TARGET_UNSUPPORTED on role="option" -> immediate click with same snapshotId succeeds
      const snap2 = clickAfterRefusal.data;
      const standaloneOpt = snap2.nodes.find(
        (n) => n.nodeId === 'testid_standalone-option',
      );
      assert.ok(standaloneOpt?.visible);
      const refusedOpt = await session.executeTool({
        name: 'select_option',
        args: { value: '独立选项', target: targetOf(snap2, standaloneOpt) },
      });
      assert.equal(refusedOpt.status, 'failed');
      assert.equal(refusedOpt.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
      assert.equal(refusedOpt.data.snapshot.snapshotId, snap2.snapshotId);
      assert.equal(refusedOpt.data.snapshot.stateVersion, snap2.stateVersion);

      const clickedOpt = await session.executeTool({
        name: 'click',
        args: { target: targetOf(snap2, standaloneOpt) },
      });
      assert.equal(clickedOpt.status, 'succeeded', clickedOpt.reasonCode ?? '');
      assert.equal(
        await session
          .getPage()
          .evaluate(() => window.state.standaloneOptionClicks),
        1,
      );

      // 3. Post-dispatch OPTION_NOT_FOUND re-captures and advances stateVersion
      const snap3 = clickedOpt.data;
      const singleNode = snap3.nodes.find(
        (n) => n.nodeId === 'testid_ep-single-trigger',
      );
      const missingRes = await session.executeTool({
        name: 'select_option',
        args: { value: '不存在的选项', target: targetOf(snap3, singleNode) },
      });
      assert.equal(missingRes.status, 'failed');
      assert.equal(missingRes.reasonCode, 'OPTION_NOT_FOUND');
      assert.notEqual(missingRes.data.snapshot.snapshotId, snap3.snapshotId);
      assert.equal(
        missingRes.data.snapshot.stateVersion,
        snap3.stateVersion + 1,
      );

      // The version check still guards a stale target: the pre-failure
      // snapshot is refused and the page is not touched.
      const nextClicksBefore = await session
        .getPage()
        .evaluate(() => window.state.nextClicks);
      const staleClick = await session.executeTool({
        name: 'click',
        args: {
          target: targetOf(
            snap3,
            snap3.nodes.find((n) => n.nodeId === 'testid_next-btn'),
          ),
        },
      });
      assert.equal(staleClick.status, 'failed');
      assert.equal(staleClick.reasonCode, 'VERSION_CONFLICT');
      assert.equal(
        await session.getPage().evaluate(() => window.state.nextClicks),
        nextClicksBefore,
      );

      // Next click using the refreshed snapshot returned in data.snapshot succeeds
      const snap4 = missingRes.data.snapshot;
      const nextBtn4 = snap4.nodes.find((n) => n.nodeId === 'testid_next-btn');
      const clickAfterMissing = await session.executeTool({
        name: 'click',
        args: { target: targetOf(snap4, nextBtn4) },
      });
      assert.equal(
        clickAfterMissing.status,
        'succeeded',
        clickAfterMissing.reasonCode ?? '',
      );

      // 4. Post-dispatch ACTION_TIMEOUT (blocker covers option after popup opens) re-captures and returns fresh snapshot
      const snap5 = clickAfterMissing.data;
      await session.getPage().evaluate(() => {
        window.state.blockOnSingleOpen = true;
      });
      const singleNode5 = snap5.nodes.find(
        (n) => n.nodeId === 'testid_ep-single-trigger',
      );
      const timeoutRes = await session.executeTool({
        name: 'select_option',
        args: { value: '超时阻断项', target: targetOf(snap5, singleNode5) },
      });
      assert.equal(timeoutRes.status, 'failed');
      assert.equal(timeoutRes.reasonCode, 'ACTION_TIMEOUT');
      assert.ok(timeoutRes.data.snapshot);
      assert.notEqual(timeoutRes.data.snapshot.snapshotId, snap5.snapshotId);
      assert.equal(
        timeoutRes.data.snapshot.stateVersion,
        snap5.stateVersion + 1,
      );
    },
  );
});

test('Chromium P23 #10A: el-cascader step-by-step selection echoes selected: true for .in-active-path, .in-checked-path, and embedded checked radio/checkbox', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/select-cascader',
    async (session, initial) => {
      // Part 1: 3-level step-by-step click with .in-active-path and .is-active
      const trigger = initial.nodes.find(
        (n) => n.nodeId === 'testid_cas-trigger',
      );
      const opened = await session.executeTool({
        name: 'click',
        args: { target: targetOf(initial, trigger) },
      });
      assert.equal(opened.status, 'succeeded');

      const findMenu = (snap, text) =>
        snap.nodes.find(
          (n) => n.visible && n.role === 'menuitem' && n.text === text,
        );

      const l1 = findMenu(opened.data, '安全运营');
      const l1Sibling = findMenu(opened.data, '平台能力');
      assert.ok(l1 && l1Sibling);
      assert.notEqual(l1.selected, true, 'level 1 unselected before click');

      const afterL1 = await session.executeTool({
        name: 'click',
        args: { target: targetOf(opened.data, l1) },
      });
      assert.equal(afterL1.status, 'succeeded');
      assert.equal(
        findMenu(afterL1.data, '安全运营')?.selected,
        true,
        'clicked level 1 (.in-active-path) echoes selected: true',
      );
      assert.notEqual(findMenu(afterL1.data, '平台能力')?.selected, true);

      const l2 = findMenu(afterL1.data, '威胁检测');
      assert.ok(l2);
      assert.notEqual(l2.selected, true);
      const afterL2 = await session.executeTool({
        name: 'click',
        args: { target: targetOf(afterL1.data, l2) },
      });
      assert.equal(afterL2.status, 'succeeded');
      assert.equal(findMenu(afterL2.data, '安全运营')?.selected, true);
      assert.equal(
        findMenu(afterL2.data, '威胁检测')?.selected,
        true,
        'clicked level 2 (.in-active-path) echoes selected: true',
      );
      assert.notEqual(findMenu(afterL2.data, '漏洞治理')?.selected, true);

      const l3 = findMenu(afterL2.data, '告警研判');
      assert.ok(l3);
      const afterL3 = await session.executeTool({
        name: 'click',
        args: { target: targetOf(afterL2.data, l3) },
      });
      assert.equal(afterL3.status, 'succeeded');
      assert.equal(
        afterL3.data.nodes.find((n) => n.nodeId === 'testid_cas-trigger')
          ?.value,
        '安全运营 / 威胁检测 / 告警研判',
      );

      // Re-open cascader: full committed 3-level path echoes selected: true
      const reopened = await session.executeTool({
        name: 'click',
        args: {
          target: targetOf(
            afterL3.data,
            afterL3.data.nodes.find((n) => n.nodeId === 'testid_cas-trigger'),
          ),
        },
      });
      assert.equal(reopened.status, 'succeeded');
      assert.equal(findMenu(reopened.data, '安全运营')?.selected, true);
      assert.equal(findMenu(reopened.data, '威胁检测')?.selected, true);
      assert.equal(findMenu(reopened.data, '告警研判')?.selected, true);
      assert.notEqual(findMenu(reopened.data, '流量回溯')?.selected, true);

      // Part 2: Radio + Checkbox cascader (.in-checked-path + embedded checked radio/checkbox)
      const checkTrigger = reopened.data.nodes.find(
        (n) => n.nodeId === 'testid_cas-check-trigger',
      );
      const openedCheck = await session.executeTool({
        name: 'click',
        args: { target: targetOf(reopened.data, checkTrigger) },
      });
      assert.equal(openedCheck.status, 'succeeded');
      // Initially: cas-group-sec has .in-active-path (selected: true), its unchecked radio is NOT selected,
      // and cas-group-ops / leaf nodes are NOT selected.
      const byId = (snap, id) =>
        snap.nodes.find((n) => n.nodeId === `testid_${id}`);
      assert.equal(byId(openedCheck.data, 'cas-group-sec')?.selected, true);
      assert.notEqual(byId(openedCheck.data, 'cas-radio-sec')?.selected, true);
      assert.notEqual(byId(openedCheck.data, 'cas-group-ops')?.selected, true);
      assert.notEqual(
        byId(openedCheck.data, 'cas-node-leaf-waf')?.selected,
        true,
      );

      // Check radio on 运维域 (no .in-active-path class, only embedded checked radio + .el-radio.is-checked)
      const opsRadio = byId(openedCheck.data, 'cas-radio-ops');
      const afterRadio = await session.executeTool({
        name: 'click',
        args: { target: targetOf(openedCheck.data, opsRadio) },
      });
      assert.equal(afterRadio.status, 'succeeded');
      assert.equal(
        byId(afterRadio.data, 'cas-group-ops')?.selected,
        true,
        'cascader node with checked embedded radio reports selected: true',
      );
      assert.equal(byId(afterRadio.data, 'cas-radio-ops')?.selected, true);

      // Check checkbox on WAF策略 -> leaf echoes selected: true AND ancestor gets .in-checked-path
      const wafCb = byId(afterRadio.data, 'cas-cb-leaf-waf');
      const afterCb = await session.executeTool({
        name: 'click',
        args: { target: targetOf(afterRadio.data, wafCb) },
      });
      assert.equal(afterCb.status, 'succeeded');
      assert.equal(
        byId(afterCb.data, 'cas-node-leaf-waf')?.selected,
        true,
        'cascader node with checked embedded checkbox reports selected: true',
      );
      assert.equal(byId(afterCb.data, 'cas-group-sec')?.selected, true);
      assert.notEqual(byId(afterCb.data, 'cas-node-leaf-ids')?.selected, true);
    },
  );
});

test('Chromium P23 #10B: active modals (.el-overlay, native dialog.showModal(), aria-modal=true) suppress background controls while preserving modal controls and higher teleported poppers', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(manager, origin, '/modal', async (session, initial) => {
    const byId = (snap, id) =>
      snap.nodes.find((n) => n.nodeId === `testid_${id}`);

    // Baseline: background controls visible and non-modal hover menu works without suppressing background
    assert.equal(byId(initial, 'bg-action')?.visible, true);
    assert.equal(byId(initial, 'bg-sidebar-menu')?.visible, true);
    const hovered = await session.executeTool({
      name: 'hover',
      args: { target: targetOf(initial, byId(initial, 'hover-trigger')) },
    });
    assert.equal(hovered.status, 'succeeded');
    assert.equal(byId(hovered.data, 'hover-export')?.visible, true);
    assert.equal(
      byId(hovered.data, 'bg-action')?.visible,
      true,
      'non-modal hover submenu does not suppress background controls',
    );

    // 1. Non-modal native <dialog open> (opened via show(), not showModal()) does NOT suppress background
    const openNonModal = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(hovered.data, byId(hovered.data, 'open-non-modal')),
      },
    });
    assert.equal(openNonModal.status, 'succeeded');
    assert.equal(byId(openNonModal.data, 'non-modal-close')?.visible, true);
    assert.equal(
      byId(openNonModal.data, 'bg-action')?.visible,
      true,
      'non-modal <dialog open> keeps background controls visible',
    );
    const closeNonModal = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          openNonModal.data,
          byId(openNonModal.data, 'non-modal-close'),
        ),
      },
    });
    assert.equal(closeNonModal.status, 'succeeded');

    // 2. Element Plus .el-overlay + .el-dialog
    const openEl = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          closeNonModal.data,
          byId(closeNonModal.data, 'open-el-modal'),
        ),
      },
    });
    assert.equal(openEl.status, 'succeeded');
    const elSnap = openEl.data;
    assert.equal(
      byId(elSnap, 'bg-action'),
      undefined,
      'background button excluded while .el-overlay modal is open',
    );
    assert.equal(
      byId(elSnap, 'bg-sidebar-menu'),
      undefined,
      'background static menu excluded while .el-overlay modal is open',
    );
    assert.equal(
      byId(elSnap, 'bg-lower-opt'),
      undefined,
      'lower z-index popper behind .el-overlay excluded',
    );
    assert.equal(byId(elSnap, 'modal-input')?.visible, true);
    assert.equal(byId(elSnap, 'modal-select')?.visible, true);
    assert.equal(byId(elSnap, 'modal-close')?.visible, true);

    // Attempting to click background button under modal snapshot fails immediately (not clickable)
    const startedBgClick = Date.now();
    const blockedBgClick = await session.executeTool({
      name: 'click',
      args: {
        target: {
          pageId: elSnap.pageId,
          frameId: 'main',
          snapshotId: elSnap.snapshotId,
          nodeId: 'testid_bg-action',
        },
      },
    });
    assert.equal(blockedBgClick.status, 'failed');
    assert.equal(blockedBgClick.reasonCode, 'TARGET_NOT_FOUND');
    assert.ok(Date.now() - startedBgClick < 2000);
    assert.equal(
      await session.getPage().evaluate(() => window.modalState.bgClicks),
      0,
    );

    // Modal-internal input + teleported .el-select__popper (z-index 2016 >= 2015) work cleanly
    const typed = await session.executeTool({
      name: 'type_text',
      args: {
        target: targetOf(elSnap, byId(elSnap, 'modal-input')),
        text: '周报',
      },
    });
    assert.equal(typed.status, 'succeeded');
    const openedModalSelect = await session.executeTool({
      name: 'click',
      args: { target: targetOf(typed.data, byId(typed.data, 'modal-select')) },
    });
    assert.equal(openedModalSelect.status, 'succeeded');
    assert.equal(
      byId(openedModalSelect.data, 'modal-opt-pdf')?.visible,
      true,
      'teleported .el-select__popper above modal stays visible',
    );
    assert.equal(
      byId(openedModalSelect.data, 'bg-action'),
      undefined,
      'background remains suppressed while modal popper is open',
    );
    const clickedPdf = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          openedModalSelect.data,
          byId(openedModalSelect.data, 'modal-opt-pdf'),
        ),
      },
    });
    assert.equal(clickedPdf.status, 'succeeded');
    assert.equal(
      await session
        .getPage()
        .evaluate(() => window.modalState.modalSelectPicked),
      'PDF 报表',
    );

    // select_option on modal's el-select also succeeds cleanly
    const selectedXlsx = await session.executeTool({
      name: 'select_option',
      args: {
        value: 'Excel 报表',
        target: targetOf(
          clickedPdf.data,
          byId(clickedPdf.data, 'modal-select'),
        ),
      },
    });
    assert.equal(
      selectedXlsx.status,
      'succeeded',
      JSON.stringify(selectedXlsx.data),
    );
    assert.equal(
      await session
        .getPage()
        .evaluate(() => window.modalState.modalSelectPicked),
      'Excel 报表',
    );

    // Stacked message-box (z-index 2020) over dialog (2015) suppresses dialog #1 until dismissed
    const openedNested = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          selectedXlsx.data,
          byId(selectedXlsx.data, 'open-nested-confirm'),
        ),
      },
    });
    assert.equal(openedNested.status, 'succeeded');
    assert.equal(byId(openedNested.data, 'modal-input'), undefined);
    assert.equal(byId(openedNested.data, 'nested-ok')?.visible, true);
    const okNested = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          openedNested.data,
          byId(openedNested.data, 'nested-ok'),
        ),
      },
    });
    assert.equal(okNested.status, 'succeeded');
    assert.equal(byId(okNested.data, 'modal-close')?.visible, true);

    // Close .el-overlay -> background button restored and clickable
    const closedEl = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(okNested.data, byId(okNested.data, 'modal-close')),
      },
    });
    assert.equal(closedEl.status, 'succeeded');
    assert.equal(byId(closedEl.data, 'bg-action')?.visible, true);
    const clickedBg1 = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(closedEl.data, byId(closedEl.data, 'bg-action')),
      },
    });
    assert.equal(clickedBg1.status, 'succeeded');
    assert.equal(
      await session.getPage().evaluate(() => window.modalState.bgClicks),
      1,
    );

    // 3. Native <dialog> opened via showModal() (<dialog open> + :modal top layer)
    const openNative = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          clickedBg1.data,
          byId(clickedBg1.data, 'open-native-modal'),
        ),
      },
    });
    assert.equal(openNative.status, 'succeeded');
    assert.equal(
      byId(openNative.data, 'bg-action'),
      undefined,
      'background excluded while native dialog.showModal() is open',
    );
    assert.equal(byId(openNative.data, 'native-modal-ok')?.visible, true);
    const clickNativeOk = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          openNative.data,
          byId(openNative.data, 'native-modal-ok'),
        ),
      },
    });
    assert.equal(clickNativeOk.status, 'succeeded');
    assert.equal(
      await session
        .getPage()
        .evaluate(() => window.modalState.nativeModalConfirmed),
      1,
    );
    const closeNative = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          clickNativeOk.data,
          byId(clickNativeOk.data, 'native-modal-close'),
        ),
      },
    });
    assert.equal(closeNative.status, 'succeeded');
    assert.equal(byId(closeNative.data, 'bg-action')?.visible, true);

    // 4. Standalone [aria-modal="true"] + higher-layer listbox & alert
    const openAria = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          closeNative.data,
          byId(closeNative.data, 'open-aria-modal'),
        ),
      },
    });
    assert.equal(openAria.status, 'succeeded');
    assert.equal(byId(openAria.data, 'bg-action'), undefined);
    assert.equal(byId(openAria.data, 'bg-lower-opt'), undefined);
    assert.equal(byId(openAria.data, 'aria-open-list')?.visible, true);
    assert.equal(byId(openAria.data, 'aria-alert')?.visible, true);

    const openAriaList = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(openAria.data, byId(openAria.data, 'aria-open-list')),
      },
    });
    assert.equal(openAriaList.status, 'succeeded');
    assert.equal(byId(openAriaList.data, 'aria-list-opt')?.visible, true);
    const pickAriaOpt = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          openAriaList.data,
          byId(openAriaList.data, 'aria-list-opt'),
        ),
      },
    });
    assert.equal(pickAriaOpt.status, 'succeeded');
    assert.equal(
      await session
        .getPage()
        .evaluate(() => window.modalState.ariaOptionClicks),
      1,
    );

    const closeAria = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(
          pickAriaOpt.data,
          byId(pickAriaOpt.data, 'aria-close'),
        ),
      },
    });
    assert.equal(closeAria.status, 'succeeded');
    assert.equal(byId(closeAria.data, 'bg-action')?.visible, true);
    const clickedBg2 = await session.executeTool({
      name: 'click',
      args: {
        target: targetOf(closeAria.data, byId(closeAria.data, 'bg-action')),
      },
    });
    assert.equal(clickedBg2.status, 'succeeded');
    assert.equal(
      await session.getPage().evaluate(() => window.modalState.bgClicks),
      2,
    );
  });
});

test('Chromium P23 #10B review: aria-modal panels that leave the page clickable (no mask, pointer-events: none) keep background controls; a masked one hides them', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(manager, origin, '/aria-non-blocking', async (session) => {
    const page = session.getPage();
    const observeAfter = async (kind) => {
      await page.evaluate((value) => window.show(value), kind);
      const observed = await session.executeTool({ name: 'observe', args: {} });
      assert.equal(observed.status, 'succeeded');
      return observed.data;
    };
    const byId = (snapshot, id) =>
      snapshot.nodes.find((node) => node.nodeId === `testid_${id}`);

    for (const kind of ['drawer', 'penetrable']) {
      const snapshot = await observeAfter(kind);
      assert.equal(byId(snapshot, 'bg-action')?.visible, true, kind);
      const clicked = await session.executeTool({
        name: 'click',
        args: { target: targetOf(snapshot, byId(snapshot, 'bg-action')) },
      });
      assert.equal(clicked.status, 'succeeded', kind);
    }
    assert.equal(await page.evaluate(() => window.bgClicks), 2);
    const penetrable = await observeAfter('penetrable');
    assert.equal(byId(penetrable, 'pen-action')?.visible, true);

    const masked = await observeAfter('drawer-mask');
    assert.equal(byId(masked, 'bg-action'), undefined);
    assert.equal(byId(masked, 'drawer-action')?.visible, true);
  });
});

const CHROMIUM_TEXT_ROLES = new Set([
  'statictext',
  'paragraph',
  'label',
  'cell',
  'listitem',
  'alert',
  'status',
  'log',
  'tooltip',
]);

function computeChromiumTextChanges(before, after) {
  const keysOf = (snap) => {
    const byId = new Map(snap.nodes.map((node) => [node.nodeId, node]));
    const map = new Map();
    for (const node of snap.nodes) {
      if (!node.visible || !CHROMIUM_TEXT_ROLES.has(node.role)) continue;
      const text = (node.name || node.text).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const owner = node.relatedNodeId
        ? (byId.get(node.relatedNodeId)?.name.trim() ?? '')
        : '';
      const key = `${owner}\u0000${text}`;
      map.set(key, owner ? `${text}（${owner}）` : text);
    }
    return map;
  };
  const prev = keysOf(before);
  const next = keysOf(after);
  return {
    appeared: [...next]
      .filter(([key]) => !prev.has(key))
      .map(([, label]) => label),
    disappeared: [...prev]
      .filter(([key]) => !next.has(key))
      .map(([, label]) => label),
  };
}

test('Chromium P23 D1: opening blocking modals (.el-overlay, native dialog:modal, masked aria-modal) on a table page suppresses background row controls while keeping row text so textChanges never lists rows as disappeared or re-appeared', async (t) => {
  const origin = await host(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  await withSession(
    manager,
    origin,
    '/modal-list-d1',
    async (session, initial) => {
      const byId = (snap, id) =>
        snap.nodes.find((node) => node.nodeId === `testid_${id}`);

      const cases = [
        {
          label: 'el-overlay',
          openBtn: 'row-open-1',
          closeBtn: 'd1-el-close',
          modalText: '正在预览订单-A001 的基础信息',
        },
        {
          label: 'native-dialog',
          openBtn: 'open-native-d1',
          closeBtn: 'd1-native-close',
          modalText: '原生框正在预览订单-A001',
        },
        {
          label: 'masked-aria-modal',
          openBtn: 'open-aria-d1',
          closeBtn: 'd1-aria-close',
          modalText: '遮罩框正在预览订单-A001',
        },
      ];

      let current = initial;
      for (const item of cases) {
        const opened = await session.executeTool({
          name: 'click',
          args: { target: targetOf(current, byId(current, item.openBtn)) },
        });
        assert.equal(opened.status, 'succeeded', `${item.label}: open`);
        const openSnap = opened.data;

        // Background interactive controls are suppressed.
        assert.equal(
          byId(openSnap, 'row-open-1'),
          undefined,
          `${item.label}: row-open-1 suppressed`,
        );
        assert.equal(
          byId(openSnap, 'row-view-2'),
          undefined,
          `${item.label}: row-view-2 suppressed`,
        );
        assert.equal(
          byId(openSnap, 'row-link-1'),
          undefined,
          `${item.label}: row-link-1 suppressed`,
        );
        assert.equal(
          byId(openSnap, item.closeBtn)?.visible,
          true,
          `${item.label}: modal close button visible`,
        );

        // Background list row cells and summary copy stay visible (enabled: false)
        // and ordered after modal controls/text.
        const modalPromptIdx = openSnap.nodes.findIndex(
          (n) => n.text === item.modalText,
        );
        const row1CellIdx = openSnap.nodes.findIndex(
          (n) => n.text === '订单-A001',
        );
        assert.ok(modalPromptIdx >= 0, `${item.label}: modal text present`);
        assert.ok(
          row1CellIdx > modalPromptIdx,
          `${item.label}: row 1 text stays visible after modal text`,
        );
        const row1Cell = openSnap.nodes[row1CellIdx];
        assert.equal(
          row1Cell.visible,
          true,
          `${item.label}: row 1 text stays visible`,
        );
        assert.equal(
          row1Cell.enabled,
          false,
          `${item.label}: background cell marked non-operable`,
        );

        // Suppressed background row button fails immediately with TARGET_NOT_FOUND.
        const clickBgRowBtn = await session.executeTool({
          name: 'click',
          args: {
            target: {
              pageId: openSnap.pageId,
              frameId: 'main',
              snapshotId: openSnap.snapshotId,
              nodeId: 'testid_row-view-2',
            },
          },
        });
        assert.equal(clickBgRowBtn.status, 'failed');
        assert.equal(clickBgRowBtn.reasonCode, 'TARGET_NOT_FOUND');

        // textChanges(before, open) must report 0 disappeared background rows.
        const openDiff = computeChromiumTextChanges(current, openSnap);
        assert.deepEqual(
          openDiff.disappeared,
          [],
          `${item.label}: no background text reported disappeared`,
        );
        assert.deepEqual(
          openDiff.appeared,
          [item.modalText],
          `${item.label}: only modal text appears`,
        );

        const closed = await session.executeTool({
          name: 'click',
          args: { target: targetOf(openSnap, byId(openSnap, item.closeBtn)) },
        });
        assert.equal(closed.status, 'succeeded', `${item.label}: close`);
        const closeSnap = closed.data;

        // textChanges(open, closed) must report 0 newly appeared background rows.
        const closeDiff = computeChromiumTextChanges(openSnap, closeSnap);
        assert.deepEqual(
          closeDiff.appeared,
          [],
          `${item.label}: closing modal does not report background rows as newly appeared`,
        );
        assert.deepEqual(closeDiff.disappeared, [item.modalText]);

        assert.equal(
          byId(closeSnap, 'row-view-2')?.visible,
          true,
          `${item.label}: background row controls restored after close`,
        );
        current = closeSnap;
      }

      // Confirm restored background row button is genuinely clickable after closing all modals.
      const clickedRow2 = await session.executeTool({
        name: 'click',
        args: { target: targetOf(current, byId(current, 'row-view-2')) },
      });
      assert.equal(clickedRow2.status, 'succeeded');
      assert.equal(
        await session.getPage().evaluate(() => window.d1State.row2Clicks),
        1,
      );
    },
  );
});
