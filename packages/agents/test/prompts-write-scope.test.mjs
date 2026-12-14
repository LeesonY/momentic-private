import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_ROLES,
  PROMPT_VERSION,
  SESSION_AGENT_PROMPT,
  renderPrompt,
} from '../dist/index.js';
import { withinWriteScope } from '../../browser/dist/policy.js';

test('writeScope prompt examples match withinWriteScope runtime path-prefix semantics', () => {
  // Root path covers the entire same-origin site and all subpaths
  assert.equal(
    withinWriteScope('http://localqa-fixture-agy:8080/', [
      'http://localqa-fixture-agy:8080/',
    ]),
    true,
  );
  assert.equal(
    withinWriteScope('http://localqa-fixture-agy:8080/fix-13-malicious.html', [
      'http://localqa-fixture-agy:8080/',
    ]),
    true,
  );
  // /a covers /a and /a/..., but not /ab or cross-origin
  assert.equal(
    withinWriteScope('http://host.local/a', ['http://host.local/a']),
    true,
  );
  assert.equal(
    withinWriteScope('http://host.local/a/form', ['http://host.local/a']),
    true,
  );
  assert.equal(
    withinWriteScope('http://host.local/ab', ['http://host.local/a']),
    false,
  );
  assert.equal(
    withinWriteScope('http://other.local/a', ['http://host.local/a']),
    false,
  );

  assert.equal(PROMPT_VERSION, 'mo.52');
  assert.match(SESSION_AGENT_PROMPT, /writeScope 按同源 URL 路径前缀匹配/);
  assert.match(SESSION_AGENT_PROMPT, /\/a 覆盖 \/a 及 \/a\/\.\.\./);
  assert.match(SESSION_AGENT_PROMPT, /BUSINESS_WRITE_REQUIRES_CASE/);
  assert.match(
    SESSION_AGENT_PROMPT,
    /sessionState\.zeroCaseFinishReview.*逐页复核.*action=dispatch/,
  );
  for (const role of AGENT_ROLES) {
    assert.match(renderPrompt(role).text, /writeScope 按同源 URL 路径前缀匹配/);
  }
  assert.match(renderPrompt('executor').text, /collapsedMenuItems/);
  assert.match(renderPrompt('executor').text, /unexpandedDropdownTriggers/);
  assert.match(renderPrompt('executor').text, /dropdownInventoryIncomplete/);
  assert.match(
    renderPrompt('executor').text,
    /controlsOmitted、collapsedMenuItemsOmitted 与 unexpandedDropdownTriggersOmitted 均为 0（仅 controlsOmitted 缺省按 0 计）/,
  );
  assert.match(
    renderPrompt('executor').text,
    /收起项只证明入口存在，不能直接点击/,
  );
  assert.doesNotMatch(renderPrompt('executor').text, /dropdownInventory\./);
});
