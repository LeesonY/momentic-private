// The planner may ask to see a page *without* signing in (the login page itself,
// a signed-out guard) while everything else is explored from the signed-in app.
// The two lists stay apart: a page seen signed out does not stop it from being
// explored signed in later, which is the point of the split.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { reviewSessionProposal } from '../dist/session-planning.js';

const context = (overrides = {}) => ({
  targetUrl: 'https://fixture.test/',
  allowedOrigins: ['https://fixture.test'],
  protectedOrigins: [],
  remainingCases: 1,
  remainingPages: 2,
  sources: [],
  existingCases: [],
  exploredUrls: [],
  signedOutExploredUrls: [],
  ...overrides,
});
const decision = (overrides = {}) => ({
  action: 'dispatch',
  rationale: '先看登录页，再看登录后的首页',
  cases: [],
  exploreTargets: [],
  coverageGaps: [],
  ...overrides,
});

test('a signed-out explore target is accepted next to the signed-in ones', () => {
  const accepted = reviewSessionProposal(
    decision({
      exploreTargets: ['https://fixture.test/home'],
      signedOutExploreTargets: ['https://fixture.test/login'],
    }),
    context(),
  );
  assert.deepEqual(accepted.exploreTargets, ['https://fixture.test/home']);
  assert.deepEqual(accepted.signedOutExploreTargets, [
    'https://fixture.test/login',
  ]);
});

test('the two lists dedupe against their own verified history, and signed-out skips explain observation availability', () => {
  // /login was already seen signed out: asking again is skipped with an
  // explicit note instead of silently disappearing.
  const repeated = reviewSessionProposal(
    decision({ signedOutExploreTargets: ['https://fixture.test/login'] }),
    context({ signedOutExploredUrls: ['https://fixture.test/login'] }),
  );
  assert.deepEqual(repeated.signedOutExploreTargets, []);
  assert.ok(
    repeated.platformNotes.some((note) =>
      note.includes('之前未登录探索过，但本轮规划上下文投影未附观察'),
    ),
  );
  const attached = reviewSessionProposal(
    decision({ signedOutExploreTargets: ['https://fixture.test/login'] }),
    context({
      signedOutExploredUrls: ['https://fixture.test/login'],
      attachedObservationUrls: ['https://fixture.test/login'],
    }),
  );
  assert.ok(
    attached.platformNotes.some((note) =>
      note.includes('当前规划上下文投影含同地址观察'),
    ),
  );
  // ...but asking for /login signed in afterwards is a different observation.
  const signedIn = reviewSessionProposal(
    decision({ exploreTargets: ['https://fixture.test/login'] }),
    context({ signedOutExploredUrls: ['https://fixture.test/login'] }),
  );
  assert.deepEqual(signedIn.exploreTargets, ['https://fixture.test/login']);
});

test('a pending signed-out task is not considered explored but is not dispatched twice', () => {
  const result = reviewSessionProposal(
    decision({ signedOutExploreTargets: ['https://fixture.test/login'] }),
    context({
      pendingExploreTargets: [
        { url: 'https://fixture.test/login', signedOut: true },
      ],
    }),
  );
  assert.deepEqual(result.signedOutExploreTargets, []);
  assert.ok(
    result.platformNotes.some((note) =>
      note.includes('未登录探索任务仍在进行，尚未取得有效观察'),
    ),
  );
});

test('one URL can be explored both ways, and the page budget covers both lists', () => {
  const both = reviewSessionProposal(
    decision({ signedOutExploreTargets: ['https://fixture.test/login'] }),
    context({ exploreTargets: [] }),
  );
  assert.deepEqual(both.signedOutExploreTargets, [
    'https://fixture.test/login',
  ]);
  // Signed in, /login redirects into the app; only the signed-out run sees
  // the login form. A smoke run that asked for both used to lose that one.
  const twice = reviewSessionProposal(
    decision({
      exploreTargets: ['https://fixture.test/login'],
      signedOutExploreTargets: ['https://fixture.test/login'],
    }),
    context(),
  );
  assert.deepEqual(twice.exploreTargets, ['https://fixture.test/login']);
  assert.deepEqual(twice.signedOutExploreTargets, [
    'https://fixture.test/login',
  ]);
  assert.deepEqual(twice.coverageGaps, []);
  const overBudget = reviewSessionProposal(
    decision({
      exploreTargets: ['https://fixture.test/a'],
      signedOutExploreTargets: [
        'https://fixture.test/b',
        'https://fixture.test/c',
      ],
    }),
    context({ remainingPages: 2 }),
  );
  assert.deepEqual(overBudget.signedOutExploreTargets, [
    'https://fixture.test/b',
  ]);
  assert.ok(
    overBudget.coverageGaps.some((gap) => gap.includes('页面预算不足')),
  );
});

test('an out-of-scope signed-out target is refused, not silently explored', () => {
  assert.throws(
    () =>
      reviewSessionProposal(
        decision({ signedOutExploreTargets: ['https://other.test/login'] }),
        context(),
      ),
    (error) => error.code === 'TARGET_NOT_ALLOWED',
  );
});

test('an old decision without the field still validates and explores signed in', () => {
  const parsed = parseContract(
    'SessionDecision',
    decision({ exploreTargets: [] }),
  );
  assert.equal(parsed.signedOutExploreTargets, undefined);
  const accepted = reviewSessionProposal(
    decision({ exploreTargets: ['https://fixture.test/home'] }),
    context(),
  );
  assert.deepEqual(accepted.signedOutExploreTargets, []);
  // Non-dispatch rounds may not smuggle explore requests of either kind.
  for (const action of ['finish', 'ask']) {
    assert.throws(
      () =>
        reviewSessionProposal(
          decision({
            action,
            signedOutExploreTargets: ['https://fixture.test/login'],
            ...(action === 'ask' ? { question: '要继续吗？' } : {}),
          }),
          context(),
        ),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  }
});

test('a malformed signed-out list is dropped with a note, not a failed round', () => {
  const accepted = reviewSessionProposal(
    decision({ signedOutExploreTargets: 'https://fixture.test/login' }),
    context(),
  );
  assert.deepEqual(accepted.signedOutExploreTargets, []);
  assert.ok(
    accepted.coverageGaps.some((gap) =>
      gap.includes('signedOutExploreTargets'),
    ),
  );
});
