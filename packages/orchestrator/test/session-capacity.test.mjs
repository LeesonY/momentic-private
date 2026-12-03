import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { validateContract } from '@localqa/contracts';
import { SESSION_DEFAULT_LIMITS } from '@localqa/domain';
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
