import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewSessionProposal } from '../dist/session-planning.js';
import { sessionOutputSchema } from '../dist/session-schemas.js';
import { SESSION_AGENT_PROMPT } from '@localqa/agents';
import { validateBrowserTool } from '@localqa/domain';

const brief = '点击查看明细后，页面应显示订单明细';
const source = { kind: 'user_spec', ref: 'brief:owned', text: brief };
const context = {
  targetUrl: 'https://fixture.test/',
  allowedOrigins: ['https://fixture.test'],
  protectedOrigins: [],
  remainingCases: 2,
  remainingPages: 2,
  sources: [source],
  existingCases: [],
  exploredUrls: [],
};
const candidate = {
  entryUrl: 'https://fixture.test/',
  title: '查看订单明细',
  summary: '检查明细入口',
  preconditions: [],
  outline: ['点击查看明细', '检查订单明细'],
  criteria: [
    {
      id: 'detail.visible',
      kind: 'semantic',
      description: brief,
      sourceKind: 'user_spec',
      sourceRef: source.ref,
      sourceQuote: brief,
      locator: null,
      expectedValue: null,
    },
  ],
};
const decision = {
  action: 'dispatch',
  rationale: '检查有明确预期的流程',
  cases: [candidate],
  exploreTargets: [],
  coverageGaps: [],
};

test('session output declares the real contract even when source-tree copies are absent', () => {
  const schema = sessionOutputSchema('SessionDecision');
  assert.ok(schema.required.includes('rationale'));
  assert.ok(schema.required.includes('coverageGaps'));
  assert.equal(schema.additionalProperties, false);
  assert.ok(schema.$defs.SessionCriterion.properties.sourceQuote);
});
test('only admitted session browser roles gain interactions; legacy and coordinator permissions stay bounded', () => {
  const click = {
    name: 'click',
    args: {
      target: {
        snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        pageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        nodeId: 'n1',
      },
    },
  };
  assert.throws(() =>
    validateBrowserTool('executor', click, context.allowedOrigins),
  );
  assert.deepEqual(
    validateBrowserTool('executor', click, context.allowedOrigins, [], true),
    click,
  );
  assert.throws(() =>
    validateBrowserTool('coordinator', click, context.allowedOrigins, [], true),
  );
});

test('session planner turns sourced business proposals into executable immutable cases', () => {
  const reviewed = reviewSessionProposal(decision, context);
  assert.equal(reviewed.cases.length, 1);
  assert.equal(reviewed.cases[0].title, candidate.title);
  assert.equal(reviewed.cases[0].criteria[0].sourceKind, 'user_spec');
  assert.equal('sourceQuote' in reviewed.cases[0].criteria[0], false);
});
test('the planner example for an observed HTTP 500 keeps the action and freezes a normal expectation', () => {
  const observation = {
    kind: 'inferred',
    ref: 'observation:detail',
    text: '点击查看明细，接口返回 HTTP 500',
  };
  // Exercise the example actually shown to the model through proposal review.
  const description =
    SESSION_AGENT_PROMPT.match(/接口类预期可写“([^”]+)”/u)?.[1];
  assert.ok(description);
  const criterion = {
    ...candidate.criteria[0],
    description,
    sourceKind: observation.kind,
    sourceRef: observation.ref,
    sourceQuote: '',
  };
  const { cases } = reviewSessionProposal(
    { ...decision, cases: [{ ...candidate, criteria: [criterion] }] },
    { ...context, sources: [observation] },
  );
  assert.equal(cases.length, 1);
  const [frozen] = cases[0].criteria;
  assert.equal(frozen.sourceKind, 'inferred');
  assert.equal(frozen.sourceRef, observation.ref);
  assert.match(frozen.description, /显示可理解的业务错误提示/u);
  assert.doesNotMatch(frozen.description, /500|5xx/iu);
});

test('the planner freezes a user-rule check against observed page inputs and result as inferred', () => {
  const observation = {
    kind: 'inferred',
    ref: 'observation:calculation',
    text: '页面显示输入值和结果值',
  };
  const userRule = {
    kind: 'user_spec',
    ref: 'brief:calculation-rule',
    text: '按明确的计算规则核对页面结果',
  };
  const description = '显示结果与按页面所列规则和输入计算的值一致';
  const criterion = {
    ...candidate.criteria[0],
    description,
    sourceKind: observation.kind,
    sourceRef: observation.ref,
    sourceQuote: '',
  };
  const { cases } = reviewSessionProposal(
    { ...decision, cases: [{ ...candidate, criteria: [criterion] }] },
    { ...context, sources: [observation, userRule] },
  );
  assert.equal(cases.length, 1);
  assert.equal(cases[0].criteria[0].sourceKind, 'inferred');
  assert.equal(cases[0].criteria[0].sourceRef, observation.ref);
  assert.equal(cases[0].criteria[0].description, description);
});

test('session planner deduplicates the same flow across rounds without weakening criteria', () => {
  const initial = reviewSessionProposal(decision, context);
  const reviewed = reviewSessionProposal(
    { ...decision, cases: [{ ...candidate, title: '同一流程换个标题' }] },
    { ...context, existingCases: initial.cases },
  );
  assert.equal(reviewed.cases.length, 0);
  assert.ok(reviewed.coverageGaps.length);
});
test('session planner refuses unauthorized targets', () => {
  assert.throws(() =>
    reviewSessionProposal(
      {
        ...decision,
        cases: [{ ...candidate, entryUrl: 'https://foreign.test/' }],
      },
      context,
    ),
  );
});
test('an unverifiable citation keeps the case but marks its criterion inferred', () => {
  // As in Mo, the session agent writes acceptance criteria; one that does not
  // check out against the sources is not rejected, only not claimed as sourced.
  for (const criterion of [
    { ...candidate.criteria[0], sourceRef: 'invented' },
    { ...candidate.criteria[0], sourceQuote: '没有给出的业务规则' },
    {
      ...candidate.criteria[0],
      sourceKind: 'generic_smoke',
      sourceRef: 'FR-016',
    },
  ]) {
    const reviewed = reviewSessionProposal(
      { ...decision, cases: [{ ...candidate, criteria: [criterion] }] },
      context,
    );
    assert.equal(reviewed.cases.length, 1);
    assert.equal(reviewed.cases[0].criteria[0].sourceKind, 'inferred');
    assert.equal(reviewed.cases[0].criteria[0].sourceRef, 'session:planner');
    assert.equal(
      reviewed.cases[0].criteria[0].description,
      candidate.criteria[0].description,
    );
  }
});
test('session planner bounds dispatch by remaining budget and rejects a contradictory finish', () => {
  const reviewed = reviewSessionProposal(decision, {
    ...context,
    remainingCases: 0,
  });
  assert.equal(reviewed.cases.length, 0);
  assert.ok(reviewed.coverageGaps.length);
  assert.throws(() =>
    reviewSessionProposal({ ...decision, action: 'finish' }, context),
  );
});
