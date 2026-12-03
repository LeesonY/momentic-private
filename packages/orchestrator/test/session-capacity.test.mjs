import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { validateContract } from '@localqa/contracts';
import { SESSION_DEFAULT_LIMITS } from '@localqa/domain';
import { SESSION_AGENT_PROMPT } from '@localqa/agents';
import { sessionModelContext } from '../dist/session-schemas.js';
import {
  SESSION_HISTORY_LIMIT,
  SESSION_ROUND_LIMIT,
} from '../dist/session-agent.js';

test('a session report holds a whole 100+ case release at the round limit', () => {
  const ids = (n) => Array.from({ length: n }, () => randomUUID());
  const urls = (n) =>
    Array.from({ length: n }, (_, i) => `https://app.example.test/page/${i}`);
  const caseIds = ids(SESSION_DEFAULT_LIMITS.maxCases);
  const report = {
    objective: '整版回归',
    round: SESSION_ROUND_LIMIT,
    status: 'reviewing',
    plan: '继续补测',
    caseIds,
    exploredUrls: urls(SESSION_DEFAULT_LIMITS.maxPages),
    signedOutExploredUrls: urls(SESSION_DEFAULT_LIMITS.maxPages),
    coverageGaps: [],
    summary: '',
    reviewedTaskIds: ids(SESSION_DEFAULT_LIMITS.maxCases * 6),
    history: Array.from({ length: SESSION_HISTORY_LIMIT }, (_, i) => ({
      round: SESSION_ROUND_LIMIT - SESSION_HISTORY_LIMIT + i + 1,
      reason: '派发下一批用例',
      caseIds: caseIds.slice(0, 4),
      exploreTargets: [],
    })),
  };
  const result = validateContract('SessionReport', report);
  assert.equal(result.success, true, JSON.stringify(result.errors ?? null));
  assert.equal(
    validateContract('SessionReport', {
      ...report,
      round: SESSION_ROUND_LIMIT + 1,
    }).success,
    false,
  );
});

test('the planner treats remaining cases as a ceiling and sees the per-case cap', () => {
  assert.match(
    SESSION_AGENT_PROMPT,
    /remainingCases[^\n]*只是剩余上限，不是要完成的数量/,
  );
  assert.match(SESSION_AGENT_PROMPT, /不要为了用满名额/);
  assert.doesNotMatch(SESSION_AGENT_PROMPT, /默认 24 个动作/);
  const context = sessionModelContext({
    session: {
      objective: '整版回归',
      round: 1,
      status: 'planning',
      plan: '',
      caseIds: [],
      exploredUrls: [],
      coverageGaps: [],
      summary: '',
      history: [],
    },
    targetUrl: 'https://app.example.test/',
    sources: [],
    observations: [],
    cases: [],
    findings: [],
    activeTasks: [],
    concurrency: SESSION_DEFAULT_LIMITS.concurrency,
    remainingCases: SESSION_DEFAULT_LIMITS.maxCases,
    remainingPages: SESSION_DEFAULT_LIMITS.maxPages,
    maxActionsPerCase: SESSION_DEFAULT_LIMITS.maxActionsPerCase,
    actionPolicy: 'non_submitting',
    taskIntent: 'flow',
    writeScope: [],
    assertionCapabilities: {
      structuredOutput: true,
      nativeTools: true,
      imageInput: true,
    },
    signIn: {
      configured: false,
      profileName: null,
      sharingPolicy: null,
      succeeded: 0,
      failed: 0,
      lastFailure: null,
    },
  });
  assert.equal(context.remainingCases, 150);
  assert.equal(context.maxActionsPerCase, 30);
});
