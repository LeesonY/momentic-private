import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  renderPrompt,
  toolSchemasForRole,
  toolsForRole,
} from '../../../packages/agents/dist/index.js';

test('regression ai_action prompt and schema omit hover without changing session tools', () => {
  for (const role of ['executor', 'reproducer']) {
    const regression = renderPrompt(role, 'regression_ai_action');
    const regressionSchemas = toolSchemasForRole(role, 'regression_ai_action');
    assert.equal(regression.allowedTools.includes('hover'), false);
    assert.equal(regression.text.includes('hover'), false);
    assert.equal(
      regressionSchemas.some((schema) => schema.name === 'hover'),
      false,
    );

    // Normal session decisions retain both the hover instruction and schema.
    const session = renderPrompt(role);
    const sessionSchemas = toolSchemasForRole(role);
    assert.equal(session.allowedTools.includes('hover'), true);
    assert.match(session.text, /鼠标悬停.*hover/);
    assert.ok(sessionSchemas.some((schema) => schema.name === 'hover'));
    assert.deepEqual(toolsForRole(role), session.allowedTools);
  }
});
