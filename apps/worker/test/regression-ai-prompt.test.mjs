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

test('regression ai_action prompt and tool schema omit hover without changing session tools', () => {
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

test('the regression worker sends an outputSchema that rejects hover', async () => {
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

  const branchHasHover = (schema) =>
    schema.$defs.ToolCall.oneOf.some(
      (branch) => branch.properties.name.const === 'hover',
    );
  assert.equal(branchHasHover(sent.outputSchema), false);
  assert.equal(
    branchHasHover(DECISION_SCHEMA),
    true,
    'the default session output contract remains unchanged',
  );
  assert.equal(
    branchHasHover(decisionSchemaForProfile('regression_ai_action')),
    false,
  );
});
