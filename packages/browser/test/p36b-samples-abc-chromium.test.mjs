/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  BrowserManager,
  WaitAndRecoveryManager,
  captureBrowserSnapshot,
  getSnapshotStateDigest,
} from '../dist/index.js';

const SAMPLE_A_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Sample A - 114 FcSearchPower ElCascader</title>
  <style>
    body { font-family: sans-serif; padding: 16px; }
    .section { margin-bottom: 36px; }
    .el-input { position: relative; display: inline-flex; align-items: center; }
    .fc-search-power { width: 400px; display: inline-flex; align-items: stretch; }
    .el-input-group__prepend { display: inline-flex; align-items: center; }
    .el-cascader {
      position: relative;
      display: inline-block;
      width: 160px;
      height: 32px;
      line-height: 32px;
      cursor: pointer;
      border: 1px solid #dcdfe6;
      border-radius: 4px;
      background: #fff;
      box-sizing: border-box;
    }
    .el-cascader .el-input,
    .el-cascader .el-input__wrapper {
      width: 100%;
      height: 30px;
      display: flex;
      align-items: center;
      box-sizing: border-box;
    }
    .el-cascader .el-input__inner {
      width: 100%;
      height: 28px;
      border: none;
      outline: none;
      padding: 0 24px 0 8px;
      background: transparent;
      cursor: pointer;
    }
    .el-cascader__tags {
      position: absolute;
      left: 4px;
      right: 24px;
      top: 50%;
      transform: translateY(-50%);
      display: flex;
      flex-wrap: nowrap;
      gap: 4px;
      align-items: center;
      pointer-events: none;
    }
    .el-tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 22px;
      padding: 0 6px;
      font-size: 12px;
      background: #f0f2f5;
      color: #606266;
      border-radius: 3px;
      white-space: nowrap;
    }
    .el-tag__close { font-style: normal; font-size: 11px; }
    .el-popper {
      position: fixed;
      z-index: 2050;
      background: #fff;
      border: 1px solid #e4e7ed;
      border-radius: 4px;
      box-shadow: 0 2px 12px rgba(0, 0, 0, 0.12);
    }
    .el-cascader-panel { display: flex; }
    .el-cascader-menu {
      min-width: 180px;
      border-right: 1px solid #e4e7ed;
      padding: 4px 0;
    }
    .el-cascader-menu:last-child { border-right: none; }
    .el-cascader-menu__wrap { height: 180px; overflow-y: auto; }
    .el-cascader-menu__list { list-style: none; margin: 0; padding: 0; }
    .el-cascader-node {
      display: flex;
      align-items: center;
      height: 34px;
      padding: 0 16px;
      cursor: pointer;
      gap: 8px;
      font-size: 13px;
      color: #606266;
    }
    .el-cascader-node:hover { background: #f5f7fa; }
    .el-cascader-node.is-active,
    .el-cascader-node.in-active-path { color: #409eff; font-weight: 600; }
    .el-cascader-node__label { flex: 1; }
    .el-cascader-node__postfix { margin-left: auto; font-style: normal; }
    .el-checkbox {
      display: inline-flex;
      align-items: center;
      cursor: pointer;
      height: 16px;
    }
    .el-checkbox__input {
      position: relative;
      display: inline-flex;
      width: 14px;
      height: 14px;
    }
    .el-checkbox__inner {
      display: inline-block;
      width: 14px;
      height: 14px;
      border: 1px solid #dcdfe6;
      border-radius: 2px;
      box-sizing: border-box;
      background: #fff;
    }
    .el-checkbox__input.is-checked .el-checkbox__inner {
      background: #409eff;
      border-color: #409eff;
    }
    .el-checkbox__original {
      opacity: 0;
      outline: none;
      position: absolute;
      margin: 0;
      width: 0;
      height: 0;
      z-index: -1;
    }
    .fc-search-criteria {
      margin-top: 8px;
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .fc-search-criteria-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      font-size: 12px;
      background: #ecf5ff;
      border-radius: 3px;
    }
  </style>
</head>
<body>
  <!-- 1. 操作日志 FcSearchPower (1-level leaves, multiple=true, collapse-tags) -->
  <section class="section">
    <h3>操作日志筛选</h3>
    <div class="el-input el-input--default el-input-group el-input-group--prepend el-input--suffix fc-search-power">
      <div class="el-input-group__prepend">
        <div
          class="el-cascader el-cascader--default el-tooltip__trigger"
          id="audit-cascader"
          data-testid="audit-cascader"
        >
          <div class="el-input el-input--default el-input--suffix">
            <div class="el-input__wrapper">
              <input
                class="el-input__inner"
                id="audit-cascader-input"
                type="text"
                readonly
                autocomplete="off"
                placeholder="请选择"
                aria-expanded="false"
                value=""
              />
            </div>
          </div>
          <div class="el-cascader__tags" id="audit-tags"></div>
        </div>
      </div>
      <div class="el-input__wrapper">
        <input class="el-input__inner" id="audit-keyword" placeholder="请输入" />
      </div>
    </div>
  </section>

  <!-- 2. 角色管理 FcSearchPower (mixed leaf + 2-level branch, multiple=true, collapse-tags) -->
  <section class="section">
    <h3>角色管理筛选</h3>
    <div class="el-input el-input--default el-input-group el-input-group--prepend el-input--suffix fc-search-power">
      <div class="el-input-group__prepend">
        <div
          class="el-cascader el-cascader--default el-tooltip__trigger"
          id="role-cascader"
          data-testid="role-cascader"
        >
          <div class="el-input el-input--default el-input--suffix">
            <div class="el-input__wrapper">
              <input
                class="el-input__inner"
                id="role-cascader-input"
                type="text"
                readonly
                autocomplete="off"
                placeholder="请选择"
                aria-expanded="false"
                value=""
              />
            </div>
          </div>
          <div class="el-cascader__tags" id="role-tags"></div>
        </div>
      </div>
      <div class="el-input__wrapper">
        <input class="el-input__inner" id="role-keyword" placeholder="请输入" />
      </div>
    </div>
    <div class="fc-search-criteria" id="role-criteria"></div>
  </section>

  <!-- 3. Single-select cascader without checkbox (must keep clicking <li> directly) -->
  <section class="section">
    <h3>单选级联兼容</h3>
    <div
      class="el-cascader el-cascader--default el-tooltip__trigger"
      id="single-cascader"
      data-testid="single-cascader"
    >
      <div class="el-input el-input--default el-input--suffix">
        <div class="el-input__wrapper">
          <input
            class="el-input__inner"
            id="single-cascader-input"
            type="text"
            readonly
            autocomplete="off"
            placeholder="请选择分类"
            aria-expanded="false"
            value=""
          />
        </div>
      </div>
    </div>
  </section>

  <!-- Teleported poppers (no aria-controls, faithful to Element Plus 2.1.10;
       positioned in the right column so an open level-2 popper never overlaps
       triggers in the left column) -->
  <div
    class="el-popper is-pure is-light el-cascader__dropdown"
    id="audit-popper"
    role="tooltip"
    aria-hidden="true"
    style="display: none; top: 20px; left: 460px;"
  >
    <div class="el-cascader-panel" id="audit-panel"></div>
  </div>

  <div
    class="el-popper is-pure is-light el-cascader__dropdown"
    id="role-popper"
    role="tooltip"
    aria-hidden="true"
    style="display: none; top: 20px; left: 460px;"
  >
    <div class="el-cascader-panel" id="role-panel"></div>
  </div>

  <div
    class="el-popper is-pure is-light el-cascader__dropdown"
    id="single-popper"
    role="tooltip"
    aria-hidden="true"
    style="display: none; top: 260px; left: 460px;"
  >
    <div class="el-cascader-panel" id="single-panel"></div>
  </div>

  <script>
    window.sampleA = {
      auditLeafRowDirectClicks: 0,
      auditLeafCheckboxClicks: 0,
      roleBranchClicks: 0,
      roleParentCheckboxClicks: 0,
      roleLeafRowDirectClicks: 0,
      roleLeafCheckboxClicks: 0,
      singleLeafClicks: 0,
    };

    // ---- 1. Audit log 1-level multiple cascader ----
    const auditOptions = ['操作人', '操作IP', '审计事件'];
    const auditChecked = new Set();
    const auditTrigger = document.getElementById('audit-cascader');
    const auditInput = document.getElementById('audit-cascader-input');
    const auditTags = document.getElementById('audit-tags');
    const auditPopper = document.getElementById('audit-popper');
    const auditPanel = document.getElementById('audit-panel');

    function renderTags(container, inputEl, values) {
      container.innerHTML = '';
      // Element Plus 2.1.10 multiple=true sets input.value to a single space
      // while keeping placeholder="请选择".
      inputEl.value = values.length > 0 ? ' ' : '';
      if (values.length === 0) return;
      const first = document.createElement('span');
      first.className = 'el-tag is-closable el-tag--info el-tag--default el-tag--light';
      first.innerHTML =
        '<span class="el-tag__content"><span>' +
        values[0] +
        '</span></span><i class="el-icon el-tag__close">×</i>';
      container.appendChild(first);
      if (values.length > 1) {
        const extra = document.createElement('span');
        extra.className = 'el-tag el-tag--info el-tag--default el-tag--light';
        extra.innerHTML =
          '<span class="el-tag__content"><span>+ ' +
          (values.length - 1) +
          '</span></span>';
        container.appendChild(extra);
      }
    }

    function renderAuditPanel() {
      auditPanel.innerHTML = '';
      const menu = document.createElement('div');
      menu.className = 'el-scrollbar el-cascader-menu';
      const wrap = document.createElement('div');
      wrap.className = 'el-cascader-menu__wrap el-scrollbar__wrap';
      const ul = document.createElement('ul');
      ul.className = 'el-scrollbar__view el-cascader-menu__list';
      ul.setAttribute('role', 'menu');

      for (const label of auditOptions) {
        const checked = auditChecked.has(label);
        const li = document.createElement('li');
        li.className = 'el-cascader-node' + (checked ? ' is-active' : '');
        li.setAttribute('role', 'menuitem');
        li.setAttribute('aria-haspopup', 'false');
        li.setAttribute('aria-expanded', 'false');
        li.setAttribute('tabindex', '-1');

        const cbLabel = document.createElement('label');
        cbLabel.className = 'el-checkbox' + (checked ? ' is-checked' : '');
        cbLabel.innerHTML =
          '<span class="el-checkbox__input' +
          (checked ? ' is-checked' : '') +
          '" aria-checked="false">' +
          '<span class="el-checkbox__inner"></span>' +
          '<input class="el-checkbox__original" type="checkbox"' +
          (checked ? ' checked' : '') +
          '></span>';
        cbLabel.addEventListener('click', (e) => {
          e.stopPropagation();
        });
        cbLabel.querySelector('input').addEventListener('change', (e) => {
          window.sampleA.auditLeafCheckboxClicks++;
          if (e.target.checked) auditChecked.add(label);
          else auditChecked.delete(label);
          renderTags(auditTags, auditInput, Array.from(auditChecked));
          renderAuditPanel();
          // FcSearchPower closes popper on 1-level leaf selection and focuses keyword input.
          auditPopper.style.display = 'none';
          auditPopper.setAttribute('aria-hidden', 'true');
          auditInput.setAttribute('aria-expanded', 'false');
          document.getElementById('audit-keyword').focus();
        });

        const textSpan = document.createElement('span');
        textSpan.className = 'el-cascader-node__label';
        textSpan.innerHTML = '<label>' + label + '</label>';

        // Faithful Element Plus 2.1.10 handleClick bug: clicking <li> text on
        // multiple=true leaf calls handleExpand() -> complete no-op!
        li.addEventListener('click', () => {
          window.sampleA.auditLeafRowDirectClicks++;
        });

        li.appendChild(cbLabel);
        li.appendChild(textSpan);
        ul.appendChild(li);
      }

      wrap.appendChild(ul);
      menu.appendChild(wrap);
      auditPanel.appendChild(menu);
    }

    auditTrigger.addEventListener('click', () => {
      const open = auditPopper.style.display === 'none';
      if (open) renderAuditPanel();
      auditPopper.style.display = open ? 'block' : 'none';
      auditPopper.setAttribute('aria-hidden', open ? 'false' : 'true');
      auditInput.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    // ---- 2. Role management mixed leaf + 2-level branch cascader ----
    const roleChecked = new Set();
    let roleExpanded = false;
    const roleTrigger = document.getElementById('role-cascader');
    const roleInput = document.getElementById('role-cascader-input');
    const roleTags = document.getElementById('role-tags');
    const roleCriteria = document.getElementById('role-criteria');
    const rolePopper = document.getElementById('role-popper');
    const rolePanel = document.getElementById('role-panel');
    const roleTypeChildren = ['系统内置', '自定义角色'];

    function renderRoleCriteria() {
      const chosen = roleTypeChildren.filter((c) => roleChecked.has(c));
      if (chosen.length === 0) {
        roleCriteria.innerHTML = '';
        return;
      }
      roleCriteria.innerHTML =
        '<div class="fc-search-criteria-item"><label class="fc-v-a-m">角色类型：' +
        chosen.join('、') +
        '</label><i class="fc-v-a-m fc-icon-close">×</i></div>';
    }

    function renderRolePanel() {
      rolePanel.innerHTML = '';
      // Level 1 menu
      const menu1 = document.createElement('div');
      menu1.className = 'el-scrollbar el-cascader-menu';
      const ul1 = document.createElement('ul');
      ul1.className = 'el-scrollbar__view el-cascader-menu__list';
      ul1.setAttribute('role', 'menu');

      // Leaf: 角色名称
      const nameLi = document.createElement('li');
      nameLi.className = 'el-cascader-node' + (roleChecked.has('角色名称') ? ' is-active' : '');
      nameLi.setAttribute('role', 'menuitem');
      nameLi.setAttribute('aria-haspopup', 'false');
      nameLi.setAttribute('tabindex', '-1');
      const nameCb = document.createElement('label');
      nameCb.className = 'el-checkbox' + (roleChecked.has('角色名称') ? ' is-checked' : '');
      nameCb.innerHTML =
        '<span class="el-checkbox__input' +
        (roleChecked.has('角色名称') ? ' is-checked' : '') +
        '" aria-checked="false"><span class="el-checkbox__inner"></span>' +
        '<input class="el-checkbox__original" type="checkbox"' +
        (roleChecked.has('角色名称') ? ' checked' : '') +
        '></span>';
      nameCb.addEventListener('click', (e) => e.stopPropagation());
      nameCb.querySelector('input').addEventListener('change', (e) => {
        window.sampleA.roleLeafCheckboxClicks++;
        if (e.target.checked) roleChecked.add('角色名称');
        else roleChecked.delete('角色名称');
        renderTags(roleTags, roleInput, Array.from(roleChecked));
        renderRolePanel();
      });
      nameLi.addEventListener('click', () => {
        window.sampleA.roleLeafRowDirectClicks++;
      });
      nameLi.appendChild(nameCb);
      const nameLbl = document.createElement('span');
      nameLbl.className = 'el-cascader-node__label';
      nameLbl.innerHTML = '<label>角色名称</label>';
      nameLi.appendChild(nameLbl);
      ul1.appendChild(nameLi);

      // Non-leaf branch: 角色类型
      const typeLi = document.createElement('li');
      const anyChildChecked = roleTypeChildren.some((c) => roleChecked.has(c));
      const allChildrenChecked = roleTypeChildren.every((c) => roleChecked.has(c));
      typeLi.className =
        'el-cascader-node' +
        (roleExpanded ? ' in-active-path' : '') +
        (anyChildChecked ? ' in-checked-path' : '');
      typeLi.setAttribute('role', 'menuitem');
      typeLi.setAttribute('aria-haspopup', 'true');
      typeLi.setAttribute('aria-expanded', roleExpanded ? 'true' : 'false');
      typeLi.setAttribute('tabindex', '-1');

      const typeCb = document.createElement('label');
      typeCb.className = 'el-checkbox' + (allChildrenChecked ? ' is-checked' : '');
      typeCb.innerHTML =
        '<span class="el-checkbox__input' +
        (allChildrenChecked ? ' is-checked' : anyChildChecked ? ' is-indeterminate' : '') +
        '" aria-checked="' +
        (anyChildChecked && !allChildrenChecked ? 'mixed' : 'false') +
        '"><span class="el-checkbox__inner"></span>' +
        '<input class="el-checkbox__original" type="checkbox"' +
        (allChildrenChecked ? ' checked' : '') +
        '></span>';
      typeCb.addEventListener('click', (e) => e.stopPropagation());
      typeCb.querySelector('input').addEventListener('change', (e) => {
        window.sampleA.roleParentCheckboxClicks++;
        for (const c of roleTypeChildren) {
          if (e.target.checked) roleChecked.add(c);
          else roleChecked.delete(c);
        }
        renderTags(roleTags, roleInput, Array.from(roleChecked));
        renderRoleCriteria();
        renderRolePanel();
      });

      const typeLbl = document.createElement('span');
      typeLbl.className = 'el-cascader-node__label';
      typeLbl.innerHTML = '<label>角色类型</label>';
      const arrow = document.createElement('i');
      arrow.className = 'el-icon arrow-right el-cascader-node__postfix';
      arrow.textContent = '›';

      typeLi.addEventListener('click', () => {
        window.sampleA.roleBranchClicks++;
        roleExpanded = true;
        renderRolePanel();
      });

      typeLi.appendChild(typeCb);
      typeLi.appendChild(typeLbl);
      typeLi.appendChild(arrow);
      ul1.appendChild(typeLi);
      menu1.appendChild(ul1);
      rolePanel.appendChild(menu1);

      // Level 2 menu when 角色类型 is expanded
      if (roleExpanded) {
        const menu2 = document.createElement('div');
        menu2.className = 'el-scrollbar el-cascader-menu';
        const ul2 = document.createElement('ul');
        ul2.className = 'el-scrollbar__view el-cascader-menu__list';
        ul2.setAttribute('role', 'menu');
        for (const childLabel of roleTypeChildren) {
          const checked = roleChecked.has(childLabel);
          const li = document.createElement('li');
          li.className = 'el-cascader-node' + (checked ? ' is-active' : '');
          li.setAttribute('role', 'menuitem');
          li.setAttribute('aria-haspopup', 'false');
          li.setAttribute('tabindex', '-1');

          const cb = document.createElement('label');
          cb.className = 'el-checkbox' + (checked ? ' is-checked' : '');
          cb.innerHTML =
            '<span class="el-checkbox__input' +
            (checked ? ' is-checked' : '') +
            '" aria-checked="false"><span class="el-checkbox__inner"></span>' +
            '<input class="el-checkbox__original" type="checkbox"' +
            (checked ? ' checked' : '') +
            '></span>';
          cb.addEventListener('click', (e) => e.stopPropagation());
          cb.querySelector('input').addEventListener('change', (e) => {
            window.sampleA.roleLeafCheckboxClicks++;
            if (e.target.checked) roleChecked.add(childLabel);
            else roleChecked.delete(childLabel);
            renderTags(roleTags, roleInput, Array.from(roleChecked));
            renderRoleCriteria();
            renderRolePanel();
          });

          const lbl = document.createElement('span');
          lbl.className = 'el-cascader-node__label';
          lbl.innerHTML = '<label>' + childLabel + '</label>';

          li.addEventListener('click', () => {
            window.sampleA.roleLeafRowDirectClicks++;
          });

          li.appendChild(cb);
          li.appendChild(lbl);
          ul2.appendChild(li);
        }
        menu2.appendChild(ul2);
        rolePanel.appendChild(menu2);
      }
    }

    roleTrigger.addEventListener('click', () => {
      const open = rolePopper.style.display === 'none';
      if (open) renderRolePanel();
      rolePopper.style.display = open ? 'block' : 'none';
      rolePopper.setAttribute('aria-hidden', open ? 'false' : 'true');
      roleInput.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    // ---- 3. Single-select cascader without .el-checkbox ----
    const singleTrigger = document.getElementById('single-cascader');
    const singleInput = document.getElementById('single-cascader-input');
    const singlePopper = document.getElementById('single-popper');
    const singlePanel = document.getElementById('single-panel');

    function renderSinglePanel() {
      singlePanel.innerHTML = '';
      const menu = document.createElement('div');
      menu.className = 'el-cascader-menu';
      const ul = document.createElement('ul');
      ul.className = 'el-cascader-menu__list';
      ul.setAttribute('role', 'menu');
      const li = document.createElement('li');
      li.className = 'el-cascader-node';
      li.setAttribute('role', 'menuitem');
      li.setAttribute('aria-haspopup', 'false');
      li.innerHTML = '<span class="el-cascader-node__label">告警研判</span>';
      li.addEventListener('click', () => {
        window.sampleA.singleLeafClicks++;
        singleInput.value = '告警研判';
        singlePopper.style.display = 'none';
        singlePopper.setAttribute('aria-hidden', 'true');
      });
      ul.appendChild(li);
      menu.appendChild(ul);
      singlePanel.appendChild(menu);
    }

    singleTrigger.addEventListener('click', () => {
      const open = singlePopper.style.display === 'none';
      if (open) renderSinglePanel();
      singlePopper.style.display = open ? 'block' : 'none';
      singlePopper.setAttribute('aria-hidden', open ? 'false' : 'true');
    });
  </script>
</body>
</html>`;

const SAMPLE_B_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Sample B - 114 FcTable Wide Sortable Table</title>
  <style>
    body { font-family: sans-serif; padding: 12px; }
    .el-table { width: 100%; overflow-x: auto; border: 1px solid #ebeef5; }
    table { border-collapse: collapse; width: max-content; }
    th, td {
      border: 1px solid #ebeef5;
      padding: 6px 10px;
      font-size: 12px;
      text-align: left;
      white-space: nowrap;
    }
    th.is-sortable { cursor: pointer; user-select: none; }
    .cell { display: inline-flex; align-items: center; gap: 4px; }
    .caret-wrapper {
      display: inline-flex;
      flex-direction: column;
      align-items: center;
      height: 14px;
      width: 24px;
      vertical-align: middle;
      cursor: pointer;
      overflow: initial;
      position: relative;
    }
    /* Exact Element Plus 2.1.10 .sort-caret CSS -> 10x10px visible box! */
    .el-table .sort-caret {
      width: 0;
      height: 0;
      border: solid 5px transparent;
      position: absolute;
      left: 7px;
    }
    .el-table .sort-caret.ascending {
      border-bottom-color: #a8abb2;
      top: -5px;
    }
    .el-table .sort-caret.descending {
      border-top-color: #a8abb2;
      bottom: -3px;
    }
    .el-table .ascending .sort-caret.ascending {
      border-bottom-color: #409eff;
    }
    .el-table .descending .sort-caret.descending {
      border-top-color: #409eff;
    }
  </style>
</head>
<body>
  <div class="el-table">
    <table>
      <thead>
        <tr id="header-row"></tr>
      </thead>
      <tbody id="body-rows"></tbody>
    </table>
  </div>
  <script>
    const params = new URLSearchParams(window.location.search);
    const rowCount = Number(params.get('rows') || '0');
    // Element Plus defaultSort: descending -> click cycle: descending -> null -> ascending -> descending
    const orders = ['descending', null, 'ascending'];
    let orderIdx = 0;
    window.sampleB = { sortClicks: 0, order: 'descending' };

    const headerRow = document.getElementById('header-row');
    // Put 更新时间 as column 25 (after 24 other sortable columns = 48 preceding static .sort-caret nodes, 50 total)
    for (let i = 1; i <= 25; i++) {
      const isUpdated = i === 25;
      const th = document.createElement('th');
      th.className =
        'el-table_1_column_' +
        i +
        (isUpdated ? ' descending' : '') +
        ' is-leaf is-sortable el-table__cell';
      th.setAttribute('colspan', '1');
      th.setAttribute('rowspan', '1');
      if (isUpdated) th.id = 'th-updated';

      const cell = document.createElement('div');
      cell.className = 'cell';
      cell.appendChild(document.createTextNode(isUpdated ? '更新时间' : '列' + i));
      const caretWrap = document.createElement('span');
      caretWrap.className = 'caret-wrapper';
      caretWrap.innerHTML =
        '<i class="sort-caret ascending"></i><i class="sort-caret descending"></i>';
      cell.appendChild(caretWrap);
      th.appendChild(cell);

      if (isUpdated) {
        th.addEventListener('click', () => {
          window.sampleB.sortClicks++;
          orderIdx = (orderIdx + 1) % orders.length;
          const next = orders[orderIdx];
          window.sampleB.order = next;
          th.classList.remove('ascending', 'descending');
          if (next) th.classList.add(next);
        });
      }
      headerRow.appendChild(th);
    }

    const tbody = document.getElementById('body-rows');
    for (let r = 0; r < rowCount; r++) {
      const tr = document.createElement('tr');
      for (let i = 1; i <= 25; i++) {
        const td = document.createElement('td');
        td.textContent = i === 25 ? '2026-12-10 10:00:00' : 'V' + r + '-' + i;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  </script>
</body>
</html>`;

const SAMPLE_C_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Sample C - 114 Element Plus 2.1.10 ElCheckbox / Disabled ElRadio / Static</title>
  <style>
    body { font-family: sans-serif; padding: 16px; }
    .block { margin-bottom: 24px; }
    .el-checkbox, .el-radio {
      display: inline-flex;
      align-items: center;
      cursor: pointer;
      color: #606266;
      font-size: 12px;
      margin-right: 16px;
    }
    .el-radio.is-disabled { cursor: not-allowed; opacity: 0.6; }
    .el-checkbox__input, .el-radio__input {
      position: relative;
      display: inline-flex;
      width: 14px;
      height: 14px;
    }
    .el-checkbox__inner, .el-radio__inner {
      display: inline-block;
      width: 14px;
      height: 14px;
      border: 1px solid #dcdfe6;
      box-sizing: border-box;
      background: #fff;
    }
    .el-checkbox__input.is-checked .el-checkbox__inner {
      background: #409eff;
      border-color: #409eff;
    }
    .el-radio__inner { border-radius: 50%; }
    /* Faithful 114 Element Plus 2.1.10 hidden native input */
    .el-checkbox__original, .el-radio__original {
      opacity: 0;
      outline: none;
      position: absolute;
      margin: 0;
      width: 0;
      height: 0;
      z-index: -1;
    }
    /* Faithful 114 CSS: 44x12px label whose text color does NOT change when checked */
    .el-checkbox__label, .el-radio__label {
      display: inline-block;
      padding-left: 8px;
      font-size: 12px;
      line-height: 1;
      color: #606266;
    }
    .el-checkbox__input.is-checked + .el-checkbox__label {
      color: #606266;
    }
    .fc-tag-in {
      display: inline-block;
      font-size: 12px;
      line-height: 1;
      padding: 2px 6px;
      background: #f4f4f5;
      color: #606266;
    }
  </style>
</head>
<body>
  <!-- 1. Export report dialog ElCheckbox (Element Plus 2.1.10 hardcoded aria-checked="false") -->
  <section class="block" id="checkbox-section">
    <div>处置状态（复选框）</div>
    <div class="el-checkbox-group" role="group">
      <label class="el-checkbox" id="cb-unhandled-label">
        <span class="el-checkbox__input" id="cb-unhandled-input-span" aria-checked="false">
          <span class="el-checkbox__inner"></span>
          <input
            class="el-checkbox__original"
            id="cb-unhandled-original"
            type="checkbox"
            aria-hidden="false"
            value="1"
          />
        </span>
        <span class="el-checkbox__label" id="cb-unhandled-text">未处置</span>
      </label>
      <label class="el-checkbox is-checked" id="cb-handled-label">
        <span class="el-checkbox__input is-checked" aria-checked="false">
          <span class="el-checkbox__inner"></span>
          <input class="el-checkbox__original" type="checkbox" value="2" checked />
        </span>
        <span class="el-checkbox__label">已处置</span>
      </label>
    </div>
  </section>

  <!-- 2. Pure static badge <span>未处置</span> (no click handler, 0 DOM change) -->
  <section class="block" id="static-section">
    <div>详情状态（纯静态）</div>
    <span class="fc-tag-in"><span id="static-unhandled-text">未处置</span></span>
  </section>

  <script>
    window.sampleC = {
      checkboxChanges: 0,
      staticClicks: 0,
    };
    const cbLabel = document.getElementById('cb-unhandled-label');
    const cbInputSpan = document.getElementById('cb-unhandled-input-span');
    const cbOriginal = document.getElementById('cb-unhandled-original');
    cbOriginal.addEventListener('change', () => {
      window.sampleC.checkboxChanges++;
      const checked = cbOriginal.checked;
      cbLabel.classList.toggle('is-checked', checked);
      cbInputSpan.classList.toggle('is-checked', checked);
      // Element Plus 2.1.10 keeps aria-checked="false" even when checked!
      cbInputSpan.setAttribute('aria-checked', 'false');
    });
    document.getElementById('static-unhandled-text').addEventListener('click', () => {
      window.sampleC.staticClicks++;
    });
  </script>
</body>
</html>`;

const SAMPLE_C_DISABLED_RADIO_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Sample C2 - 114 DealDialog Disabled ElRadio</title>
  <style>
    body { font-family: sans-serif; padding: 16px; }
    .el-radio {
      display: inline-flex;
      align-items: center;
      color: #606266;
      font-size: 12px;
    }
    .el-radio.is-disabled { cursor: not-allowed; opacity: 0.6; }
    .el-radio__input { position: relative; display: inline-flex; width: 14px; height: 14px; }
    .el-radio__inner {
      display: inline-block;
      width: 14px;
      height: 14px;
      border: 1px solid #dcdfe6;
      border-radius: 50%;
      box-sizing: border-box;
      background: #fff;
    }
    .el-radio__original {
      opacity: 0;
      position: absolute;
      width: 0;
      height: 0;
      z-index: -1;
    }
    .el-radio__label {
      display: inline-block;
      padding-left: 8px;
      font-size: 12px;
      line-height: 1;
    }
  </style>
</head>
<body>
  <section class="block" id="radio-section">
    <div>处置单选（禁用）</div>
    <div class="el-radio-group" role="radiogroup">
      <label class="el-radio is-disabled" aria-disabled="true" id="radio-disabled-label">
        <span class="el-radio__input is-disabled">
          <span class="el-radio__inner"></span>
          <input class="el-radio__original" type="radio" disabled value="1" />
        </span>
        <span class="el-radio__label" id="radio-disabled-text">未处置</span>
      </label>
    </div>
  </section>
  <script>
    window.sampleCDisabled = { disabledRadioClicks: 0 };
    document.getElementById('radio-disabled-text').addEventListener('click', () => {
      window.sampleCDisabled.disabledRadioClicks++;
    });
  </script>
</body>
</html>`;

async function startFixtureServer(t) {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/sample-a') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(SAMPLE_A_HTML);
      return;
    }
    if (url.pathname === '/sample-b') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(SAMPLE_B_HTML);
      return;
    }
    if (url.pathname === '/sample-c') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(SAMPLE_C_HTML);
      return;
    }
    if (url.pathname === '/sample-c-disabled') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(SAMPLE_C_DISABLED_RADIO_HTML);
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

// session.observe()/executeTool() return redacted snapshot clones, whereas
// snapshotStateDigests is keyed by raw uncloned BrowserSnapshot identity
// (used directly inside session/executor/waiter). Capture a discarded raw
// snapshot to inspect the live process-local stateDigest without evicting
// session witnesses.
async function captureRawStateDigest(page) {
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
  return getSnapshotStateDigest(rawSnap);
}

test('Chromium P36b Sample A: FcSearchPower multi-select el-cascader auto-clicks leaf .el-checkbox, preserves non-leaf expansion & single-select, and populates combobox.value + fingerprint', async (t) => {
  const origin = await startFixtureServer(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  const waiter = new WaitAndRecoveryManager();

  await withSession(manager, origin, '/sample-a', async (session, initial) => {
    const page = session.getPage();
    let snap = initial;

    // 1. Initial audit cascader: combobox, placeholder="请选择", empty tags -> value undefined
    const auditCombo0 = snap.nodes.find(
      (n) => n.nodeId === 'testid_audit-cascader',
    );
    assert.equal(auditCombo0?.role, 'combobox');
    assert.equal(auditCombo0?.placeholder, '请选择');
    assert.equal(auditCombo0?.value, undefined);
    const fpInitial = waiter.computeFingerprint(snap);
    const digestInitial = await captureRawStateDigest(page);
    assert.ok(digestInitial, 'initial raw snapshot must have stateDigest');

    // 2. Open audit cascader -> popper visible & changes fingerprint/stateDigest
    const openAudit = await clickNode(session, snap, auditCombo0);
    assert.equal(openAudit.status, 'succeeded', JSON.stringify(openAudit.data));
    snap = openAudit.data;
    const digestAfterOpen = await captureRawStateDigest(page);
    assert.ok(digestAfterOpen, 'open raw snapshot must have stateDigest');
    assert.notEqual(digestAfterOpen, digestInitial);
    assert.notEqual(waiter.computeFingerprint(snap), fpInitial);
    const operatorItem = snap.nodes.find(
      (n) => n.visible && n.role === 'menuitem' && n.text === '操作人',
    );
    assert.ok(operatorItem, '1-level leaf menuitem "操作人" must be visible');

    // 3. Click leaf menuitem "操作人" -> executor redirects to embedded .el-checkbox!
    const fpBeforeCheck = waiter.computeFingerprint(snap);
    const pickedAudit = await clickNode(session, snap, operatorItem);
    assert.equal(
      pickedAudit.status,
      'succeeded',
      JSON.stringify(pickedAudit.data),
    );
    snap = pickedAudit.data;

    // Verify popper closed, combobox.value === "操作人", placeholder still "请选择", fingerprint changed
    const auditComboAfter = snap.nodes.find(
      (n) => n.nodeId === 'testid_audit-cascader',
    );
    assert.equal(auditComboAfter?.value, '操作人');
    assert.equal(auditComboAfter?.placeholder, '请选择');
    assert.equal(
      await page.evaluate(
        () => document.getElementById('audit-popper').style.display,
      ),
      'none',
    );
    const fpAfterAudit = waiter.computeFingerprint(snap);
    assert.notEqual(fpAfterAudit, fpInitial);
    assert.notEqual(fpAfterAudit, fpBeforeCheck);

    // Confirm click hit embedded .el-checkbox (NOT <li> directly)
    const auditCounters = await page.evaluate(() => window.sampleA);
    assert.equal(auditCounters.auditLeafCheckboxClicks, 1);
    assert.equal(auditCounters.auditLeafRowDirectClicks, 0);

    // 4. Role management cascader: click non-leaf "角色类型" expands level 2 without checking parent checkbox
    const roleCombo0 = snap.nodes.find(
      (n) => n.nodeId === 'testid_role-cascader',
    );
    const openRole = await clickNode(session, snap, roleCombo0);
    assert.equal(openRole.status, 'succeeded');
    snap = openRole.data;

    const roleTypeBranch = snap.nodes.find(
      (n) => n.visible && n.role === 'menuitem' && n.text.includes('角色类型'),
    );
    assert.ok(roleTypeBranch, 'non-leaf menuitem "角色类型" must be visible');
    const expandedRole = await clickNode(session, snap, roleTypeBranch);
    assert.equal(expandedRole.status, 'succeeded');
    snap = expandedRole.data;

    const builtInLeaf = snap.nodes.find(
      (n) => n.visible && n.role === 'menuitem' && n.text === '系统内置',
    );
    assert.ok(
      builtInLeaf,
      'level-2 leaf "系统内置" must expand after branch click',
    );
    assert.equal(
      await page.evaluate(() => window.sampleA.roleParentCheckboxClicks),
      0,
      'clicking non-leaf branch must expand submenu, not check parent checkbox',
    );
    assert.equal(await page.evaluate(() => window.sampleA.roleBranchClicks), 1);

    // 5. Click level-2 leaf "系统内置" -> auto-clicks embedded .el-checkbox -> tag + criteria rendered
    const fpBeforeBuiltIn = waiter.computeFingerprint(snap);
    const pickedBuiltIn = await clickNode(session, snap, builtInLeaf);
    assert.equal(pickedBuiltIn.status, 'succeeded');
    snap = pickedBuiltIn.data;
    assert.equal(
      snap.nodes.find((n) => n.nodeId === 'testid_role-cascader')?.value,
      '系统内置',
    );
    assert.notEqual(waiter.computeFingerprint(snap), fpBeforeBuiltIn);
    assert.ok(
      snap.nodes.some(
        (n) => n.visible && n.text.includes('角色类型：系统内置'),
      ),
      'fc-search-criteria-item should reflect checked level-2 option',
    );

    // 6. Click second level-2 leaf "自定义角色" -> collapse-tags shows "系统内置, + 1"
    const customRoleLeaf = snap.nodes.find(
      (n) => n.visible && n.role === 'menuitem' && n.text === '自定义角色',
    );
    assert.ok(customRoleLeaf);
    const fpBeforeSecond = waiter.computeFingerprint(snap);
    const pickedSecond = await clickNode(session, snap, customRoleLeaf);
    assert.equal(pickedSecond.status, 'succeeded');
    snap = pickedSecond.data;
    assert.equal(
      snap.nodes.find((n) => n.nodeId === 'testid_role-cascader')?.value,
      '系统内置, + 1',
    );
    assert.notEqual(waiter.computeFingerprint(snap), fpBeforeSecond);
    assert.equal(
      await page.evaluate(() => window.sampleA.roleLeafRowDirectClicks),
      0,
    );
    assert.equal(
      await page.evaluate(() => window.sampleA.roleLeafCheckboxClicks),
      2,
    );

    // 7. Single-select cascader (no .el-checkbox) keeps clicking <li> directly
    const singleCombo = snap.nodes.find(
      (n) => n.nodeId === 'testid_single-cascader',
    );
    const openSingle = await clickNode(session, snap, singleCombo);
    assert.equal(openSingle.status, 'succeeded');
    snap = openSingle.data;
    const singleLeaf = snap.nodes.find(
      (n) => n.visible && n.role === 'menuitem' && n.text === '告警研判',
    );
    assert.ok(singleLeaf);
    const pickedSingle = await clickNode(session, snap, singleLeaf);
    assert.equal(pickedSingle.status, 'succeeded');
    assert.equal(
      pickedSingle.data.nodes.find((n) => n.nodeId === 'testid_single-cascader')
        ?.value,
      '告警研判',
    );
    assert.equal(await page.evaluate(() => window.sampleA.singleLeafClicks), 1);
  });
});

test('Chromium P36b Sample B: 25-column el-table with 50 visible 10x10px static .sort-caret icons permits 6 consecutive clicks (2 cycles) and blocks 7th on both 0-row and 1-row tables', async (t) => {
  const origin = await startFixtureServer(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());

  for (const rowCount of [0, 1]) {
    await withSession(
      manager,
      origin,
      `/sample-b?rows=${rowCount}`,
      async (session, initial) => {
        const page = session.getPage();
        // Verify fixture actually renders 50 visible 10x10px static .sort-caret icons!
        const caretStats = await page.evaluate(() => {
          const carets = Array.from(document.querySelectorAll('.sort-caret'));
          return {
            total: carets.length,
            visibleCount: carets.filter((el) => {
              const r = el.getBoundingClientRect();
              return (
                Math.round(r.width) === 10 &&
                Math.round(r.height) === 10 &&
                el.checkVisibility()
              );
            }).length,
          };
        });
        assert.deepEqual(caretStats, { total: 50, visibleCount: 50 });

        let snap = initial;
        const expectedOrders = [
          null,
          'ascending',
          'descending',
          null,
          'ascending',
          'descending',
        ];
        const digests = [await captureRawStateDigest(page)];

        const clickUpdatedHeader = async () => {
          const headerText = snap.nodes.find(
            (n) =>
              n.visible && n.role === 'statictext' && n.text === '更新时间',
          );
          assert.ok(
            headerText,
            `expected visible statictext "更新时间" (rows=${rowCount})`,
          );
          const res = await clickNode(session, snap, headerText);
          if (res.status === 'succeeded') snap = res.data;
          return res;
        };

        for (let i = 0; i < 6; i++) {
          const res = await clickUpdatedHeader();
          assert.equal(
            res.status,
            'succeeded',
            `rows=${rowCount} sort click #${i + 1} should succeed (got ${res.reasonCode})`,
          );
          assert.equal(
            await page.evaluate(() => window.sampleB.order),
            expectedOrders[i],
          );
          digests.push(await captureRawStateDigest(page));
        }

        // First 3 states (descending, null, ascending) must have 3 distinct stateDigests
        // (descending & ascending are non-empty hashes; on a 0-row table unsorted `null` has no active state).
        assert.ok(digests[0], 'descending state must have non-empty digest');
        assert.ok(digests[2], 'ascending state must have non-empty digest');
        assert.equal(new Set(digests.slice(0, 3)).size, 3);
        assert.equal(await page.evaluate(() => window.sampleB.sortClicks), 6);

        // 7th click enters round 3 of the 3-state cycle -> blocked pre-dispatch!
        const blocked = await clickUpdatedHeader();
        assert.equal(blocked.status, 'failed');
        assert.equal(blocked.reasonCode, 'REPEATED_ACTION_LIMIT');
        assert.equal(await page.evaluate(() => window.sampleB.sortClicks), 6);
      },
    );
  }
});

test('Chromium P36b Sample C: Element Plus 2.1.10 el-checkbox with hardcoded aria-checked="false" updates selected + fingerprint on toggle, while disabled el-radio rejects TARGET_DISABLED and static text trips REPEATED_ACTION_LIMIT on 3rd click', async (t) => {
  const origin = await startFixtureServer(t);
  const manager = new BrowserManager();
  t.after(() => manager.close());
  const waiter = new WaitAndRecoveryManager();

  await withSession(manager, origin, '/sample-c', async (session, initial) => {
    const page = session.getPage();

    // Confirm fixture matches Element Plus 2.1.10 traps: 0x0 opacity:0 input + hardcoded aria-checked="false"
    const domTrap = await page.evaluate(() => {
      const orig = document.getElementById('cb-unhandled-original');
      const rect = orig.getBoundingClientRect();
      const style = window.getComputedStyle(orig);
      const span = document.getElementById('cb-unhandled-input-span');
      return {
        width: rect.width,
        height: rect.height,
        opacity: style.opacity,
        ariaChecked: span.getAttribute('aria-checked'),
      };
    });
    assert.deepEqual(domTrap, {
      width: 0,
      height: 0,
      opacity: '0',
      ariaChecked: 'false',
    });

    let snap = initial;
    // There are 2 visible statictext nodes named "未处置" in document order:
    // [0] ElCheckbox label, [1] pure static <span>.
    const unhandledTexts = (s) =>
      s.nodes.filter(
        (n) => n.visible && n.role === 'statictext' && n.text === '未处置',
      );
    assert.equal(unhandledTexts(snap).length, 2);
    assert.equal(unhandledTexts(snap)[0].selected, undefined);

    // 1. Toggle ElCheckbox "未处置": check -> uncheck -> check -> uncheck (4 clicks = 2 rounds) all succeed!
    const expectedSelected = [true, undefined, true, undefined];
    for (let i = 0; i < 4; i++) {
      const prevFp = waiter.computeFingerprint(snap);
      const prevDigest = await captureRawStateDigest(page);
      assert.ok(prevDigest, 'pre-toggle raw snapshot must have stateDigest');
      const res = await clickNode(session, snap, unhandledTexts(snap)[0]);
      assert.equal(
        res.status,
        'succeeded',
        `checkbox toggle #${i + 1} should succeed (got ${res.reasonCode})`,
      );
      snap = res.data;
      assert.equal(unhandledTexts(snap)[0].selected, expectedSelected[i]);
      const nextDigest = await captureRawStateDigest(page);
      assert.ok(nextDigest, 'post-toggle raw snapshot must have stateDigest');
      assert.notEqual(nextDigest, prevDigest);
      assert.notEqual(waiter.computeFingerprint(snap), prevFp);
      // Verify Element Plus 2.1.10 trap remained active: aria-checked stayed "false"!
      assert.equal(
        await page.evaluate(() =>
          document
            .getElementById('cb-unhandled-input-span')
            .getAttribute('aria-checked'),
        ),
        'false',
      );
    }
    assert.equal(await page.evaluate(() => window.sampleC.checkboxChanges), 4);

    // 5th click enters round 3 of 2-step toggle cycle -> blocked pre-dispatch!
    const cbBlocked = await clickNode(session, snap, unhandledTexts(snap)[0]);
    assert.equal(cbBlocked.status, 'failed');
    assert.equal(cbBlocked.reasonCode, 'REPEATED_ACTION_LIMIT');
    assert.equal(await page.evaluate(() => window.sampleC.checkboxChanges), 4);

    // 2. Pure static <span>未处置</span>: 0 DOM change -> 1st & 2nd inert, 3rd blocked with REPEATED_ACTION_LIMIT
    for (let i = 0; i < 2; i++) {
      const res = await clickNode(session, snap, unhandledTexts(snap)[1]);
      assert.equal(
        res.status,
        'succeeded',
        `static text click #${i + 1} (got ${res.reasonCode})`,
      );
      snap = res.data;
    }
    const staticBlocked = await clickNode(
      session,
      snap,
      unhandledTexts(snap)[1],
    );
    assert.equal(staticBlocked.status, 'failed');
    assert.equal(staticBlocked.reasonCode, 'REPEATED_ACTION_LIMIT');
    assert.equal(await page.evaluate(() => window.sampleC.staticClicks), 2);
  });

  // 3. DealDialog disabled ElRadio "未处置" (<label aria-disabled="true">): rejected pre-dispatch with TARGET_DISABLED (0 clicks)
  await withSession(
    manager,
    origin,
    '/sample-c-disabled',
    async (session, initial) => {
      const page = session.getPage();
      const disabledRadioText = initial.nodes.find(
        (n) => n.visible && n.role === 'statictext' && n.text === '未处置',
      );
      assert.ok(disabledRadioText, 'disabled ElRadio label must be visible');
      const radioBlocked = await clickNode(session, initial, disabledRadioText);
      assert.equal(radioBlocked.status, 'failed');
      assert.equal(
        radioBlocked.reasonCode,
        'TARGET_DISABLED',
        `disabled el-radio should reject TARGET_DISABLED, got ${radioBlocked.reasonCode}`,
      );
      assert.equal(
        await page.evaluate(() => window.sampleCDisabled.disabledRadioClicks),
        0,
      );
    },
  );
});
