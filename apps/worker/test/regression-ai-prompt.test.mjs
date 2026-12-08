import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DECISION_SCHEMA,
  decisionSchemaForProfile,
  renderPrompt,
  toolSchemasForRole,
  toolsForRole,
} from '../../../packages/agents/dist/index.js';
import { Worker } from '../dist/index.js';

test('regression ai_action prompt and tool schema omit hover and switch_page without changing session tools', () => {
  for (const role of ['executor', 'reproducer']) {
    const regression = renderPrompt(role, 'regression_ai_action');
    const regressionSchemas = toolSchemasForRole(role, 'regression_ai_action');
    assert.equal(regression.allowedTools.includes('hover'), false);
    assert.equal(regression.allowedTools.includes('switch_page'), false);
    assert.equal(regression.text.includes('hover'), false);
    assert.equal(regression.text.includes('switch_page'), false);
    assert.equal(
      regressionSchemas.some((schema) => schema.name === 'hover'),
      false,
    );
    assert.equal(
      regressionSchemas.some((schema) => schema.name === 'switch_page'),
      false,
    );

    // Normal session decisions retain both hover and switch_page instructions and schemas.
    const session = renderPrompt(role);
    const sessionSchemas = toolSchemasForRole(role);
    assert.equal(session.allowedTools.includes('hover'), true);
    assert.equal(session.allowedTools.includes('switch_page'), true);
    assert.match(session.text, /鼠标悬停.*hover/);
    assert.match(session.text, /openPages.*switch_page/);
    assert.ok(sessionSchemas.some((schema) => schema.name === 'hover'));
    assert.ok(sessionSchemas.some((schema) => schema.name === 'switch_page'));
    assert.deepEqual(toolsForRole(role), session.allowedTools);
  }
});

test('the regression worker sends an outputSchema that rejects hover and switch_page', async () => {
  let sent;
  const worker = new Worker({
    runtime: {
      async model(_proof, _role, payload) {
        sent = payload;
        return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
      },
    },
    browser: {},
    scratch: '.',
  });
  await worker.decide(
    {},
    'executor',
    [],
    new AbortController().signal,
    true,
    'regression_ai_action',
  );

  const branchHasTool = (schema, toolName) =>
    schema.$defs.ToolCall.oneOf.some(
      (branch) => branch.properties.name.const === toolName,
    );
  for (const excluded of ['hover', 'switch_page']) {
    assert.equal(branchHasTool(sent.outputSchema, excluded), false);
    assert.equal(
      branchHasTool(DECISION_SCHEMA, excluded),
      true,
      `the default session output contract retains ${excluded}`,
    );
    assert.equal(
      branchHasTool(decisionSchemaForProfile('regression_ai_action'), excluded),
      false,
    );
  }
});
