import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getValidator } from '@localqa/contracts';
import { hashPayload } from '@localqa/storage';
import {
  reviewSessionProposal,
  sessionCaseFingerprint,
} from '../dist/session-planning.js';
import {
  sessionModelContext,
  sessionOutputSchema,
} from '../dist/session-schemas.js';
import { retrySessionCases } from '../dist/session-retries.js';
import { authProfileFixture } from './fixtures/auth-profile.mjs';
import { candidate, proposal, sessionFixture } from './fixtures/session.mjs';

const planningContext = {
  targetUrl: 'https://fixture.test/',
  allowedOrigins: ['https://fixture.test'],
  protectedOrigins: [],
  remainingCases: 30,
  remainingPages: 30,
  sources: [],
  existingCases: [],
  exploredUrls: [],
};

test('requiresLogin is optional boolean in proposals and stored cases, with legacy true semantics', () => {
  const schema = sessionOutputSchema('SessionDecision').$defs.SessionCase;
  assert.equal(schema.properties.requiresLogin.type, 'boolean');
  assert.equal(schema.properties.requiresLogin.default, true);
  assert.equal(schema.required.includes('requiresLogin'), false);
  for (const value of [undefined, true, false]) {
    const c = {
      ...candidate(),
      ...(value === undefined ? {} : { requiresLogin: value }),
    };
    assert.ok(getValidator('SessionDecision')(proposal({ cases: [c] })));
    const accepted = reviewSessionProposal(
      proposal({ cases: [c] }),
      planningContext,
    ).cases[0];
    assert.equal(accepted.requiresLogin, value);
    const { entryUrl: _url, ...candidateDoc } = accepted;
    assert.ok(getValidator('CandidateCase')(candidateDoc));
  }
  for (const value of [null, 0, 1, 'false', '', [], {}])
    assert.equal(
      getValidator('SessionDecision')(
        proposal({ cases: [{ ...candidate(), requiresLogin: value }] }),
      ),
      false,
    );
});

test('planning persists requiresLogin and exposes it in both manager contexts', async () => {
  for (const value of [undefined, true, false]) {
    const fixture = sessionFixture();
    const c = {
      ...candidate(),
      ...(value === undefined ? {} : { requiresLogin: value }),
    };
    await fixture.agent.applyPlan(
      fixture.client,
      fixture.run,
      fixture.manager,
      proposal({ cases: [c] }),
    );
    const definition = [...fixture.state.cases.values()][0];
    assert.equal(definition.requiresLogin, value);
    const context = await fixture.agent.context(fixture.client, fixture.run);
    for (const purpose of ['plan', 'summarize'])
      assert.equal(
        sessionModelContext(context, purpose).cases[0].requiresLogin,
        value !== false,
      );
  }
});

test('signed-out and signed-in cases are distinct, while missing and true remain duplicates', () => {
  const c = candidate();
  const signedOut = { ...c, requiresLogin: false };
  assert.equal(
    sessionCaseFingerprint(c, planningContext.targetUrl),
    sessionCaseFingerprint(
      { ...c, requiresLogin: true },
      planningContext.targetUrl,
    ),
  );
  assert.notEqual(
    sessionCaseFingerprint(c, planningContext.targetUrl),
    sessionCaseFingerprint(signedOut, planningContext.targetUrl),
  );
  const accepted = reviewSessionProposal(
    proposal({ cases: [c, signedOut] }),
    planningContext,
  );
  assert.equal(accepted.cases.length, 2);
  const duplicate = reviewSessionProposal(
    proposal({ cases: [{ ...c, requiresLogin: true }] }),
    { ...planningContext, existingCases: accepted.cases },
  );
  assert.equal(duplicate.cases.length, 0);
});

test('work dispatches signIn only when requiresLogin is not false, and signed-out cases execute withoutSignIn', async () => {
  for (const requiresLogin of [undefined, true, false]) {
    const fixture = authProfileFixture();
    const definition = fixture.state.cases.get(fixture.task.case_id);
    if (requiresLogin !== undefined) definition.requiresLogin = requiresLogin;
    const work = await fixture.coordinator.work(fixture.scope, fixture.proof);
    if (requiresLogin === false) {
      assert.equal(work.signIn, undefined);
      assert.equal(work.withoutSignIn, true);
      assert.equal(work.authStateId, null);
      await assert.rejects(
        fixture.coordinator.allocateAuthSession(fixture.scope, fixture.proof),
        (e) => e?.code === 'POLICY_DENIED',
      );
      const grant = await fixture.coordinator.grantAction(
        fixture.scope,
        fixture.proof,
        { name: 'observe', args: {} },
      );
      assert.equal(grant.call.name, 'observe');
      assert.equal(fixture.auth.sessions.size, 0);
    } else {
      assert.equal(work.signIn, true);
      assert.equal(work.withoutSignIn, undefined);
      assert.equal(work.authStateId, null);
    }
  }
});

test('shared_state Work imports only a fully matching run/profile/context/epoch/origin tuple', async () => {
  const valid = authProfileFixture();
  installSharedStateQueries(valid, {
    scope: {
      scope_status: 'granted',
      current_state_id: 'state-valid',
      scope_context_version: valid.run.contextVersion,
      scope_profile_id: valid.auth.profileId,
      scope_profile_version: 1,
      scope_auth_epoch: 3,
    },
    state: {
      state_id: 'state-valid',
      state_status: 'granted',
      state_profile_id: valid.auth.profileId,
      state_profile_version: 1,
      state_context_version: valid.run.contextVersion,
      state_auth_epoch: 3,
      origin_fingerprint: hashPayload(['https://fixture.test']),
      creator_status: 'ended',
      creator_end_reason: 'signed_in',
      creator_summary: 'execute',
      creator_role: 'executor',
      creator_job_id: 'creator-task',
      capture_fencing_token: 7,
      creator_result: {
        sharedAuthCaptureLeader: {
          profileId: valid.auth.profileId,
          profileVersion: 1,
          contextVersion: valid.run.contextVersion,
          authEpoch: 3,
          taskId: 'creator-task',
          fencingToken: 7,
        },
      },
      session_id: 'creator-session',
      capture_status: 'consumed',
      capture_gate_session_id: 'creator-session',
      capture_gate_epoch: 3,
      capture_gate_result: 'passed',
    },
  });
  const imported = await valid.coordinator.work(valid.scope, valid.proof);
  assert.equal(imported.authStateId, 'state-valid');
  assert.equal(imported.signIn, undefined);
  assert.equal(imported.captureSharedState, undefined);

  const profileId = (fixture) => fixture.auth.profileId;
  const expectedOrigin = hashPayload(['https://fixture.test']);
  const mismatches = [
    ['scope profile id', { scope_profile_id: 'other-profile' }],
    ['scope profile version', { scope_profile_version: 2 }],
    ['state profile id', { state_profile_id: 'other-profile' }],
    ['state profile version', { state_profile_version: 2 }],
    ['scope status', { scope_status: 'initializing' }],
    ['state status', { state_status: 'revoked' }],
    ['state pointer', { state_id: 'other-state' }],
    ['missing state row', { state_id: null }],
    ['scope context version', { scope_context_version: 98 }],
    ['state context version', { state_context_version: 99 }],
    ['auth epoch', { state_auth_epoch: 2 }],
    [
      'origin fingerprint',
      { origin_fingerprint: hashPayload(['https://other.test']) },
    ],
  ];
  for (const [label, mismatch] of mismatches) {
    const fixture = authProfileFixture();
    installSharedStateQueries(fixture, {
      scope: {
        scope_status: 'granted',
        current_state_id: 'state-1',
        scope_context_version: fixture.run.contextVersion,
        scope_profile_id: profileId(fixture),
        scope_profile_version: 1,
        scope_auth_epoch: 1,
      },
      state: {
        state_id: 'state-1',
        state_status: 'granted',
        state_profile_id: profileId(fixture),
        state_profile_version: 1,
        state_context_version: fixture.run.contextVersion,
        state_auth_epoch: 1,
        origin_fingerprint: expectedOrigin,
        ...mismatch,
      },
    });
    const work = await fixture.coordinator.work(fixture.scope, fixture.proof);
    assert.equal(work.authStateId, null, label);
    assert.equal(work.signIn, true, label);
    assert.equal(work.captureSharedState, true, label);
  }
});

test('shared_state does not elect a capture leader for a post-freeze profile version', async () => {
  const fixture = authProfileFixture();
  const newer = structuredClone(fixture.auth.versions.get(1).document);
  newer.version = 2;
  fixture.auth.versions.set(2, {
    document: newer,
    secret_id: fixture.auth.versions.get(1).secret_id,
    secret_version: 2,
  });
  fixture.auth.head = 2;
  const work = await fixture.coordinator.work(fixture.scope, fixture.proof);
  assert.equal(fixture.run.effectiveConfig.authProfileVersion, 1);
  assert.equal(
    work.signIn,
    true,
    'legacy task-local self sign-in remains available',
  );
  assert.equal(work.captureSharedState, undefined);
  assert.equal(work.authStateId, null);
  assert.equal(fixture.auth.captureLeader, null);
});

test('exclusive_run keeps task-local login instead of switching to shared-state capture', async () => {
  const fixture = authProfileFixture();
  fixture.auth.versions.get(1).document.sharingPolicy = 'exclusive_run';
  const work = await fixture.coordinator.work(fixture.scope, fixture.proof);
  assert.equal(work.signIn, true);
  assert.equal(work.captureSharedState, undefined);
  assert.equal(work.authStateId, null);
});

test('shared_state Work elects one publisher and requeues a concurrent child before opening a browser', async () => {
  const fixture = authProfileFixture();
  installSharedStateQueries(fixture);
  const first = await fixture.coordinator.work(fixture.scope, fixture.proof);
  assert.equal(first.signIn, true);
  assert.equal(first.captureSharedState, true);
  assert.equal(first.authStateId, null);

  const secondTask = fixture.addJob(fixture.task.case_id, {
    role: 'executor',
    stage: 'execute',
    status: 'running',
  });
  fixture.bindTask(secondTask);
  const second = await fixture.coordinator.work(fixture.scope, fixture.proof);
  assert.equal(second.deferredAuthState, true);
  assert.equal(second.signIn, undefined);
  assert.equal(second.authStateId, null);
  assert.equal(fixture.auth.captureLeader.taskId, first.task.id);
  assert.equal(secondTask.status, 'queued');
});

function validSharedState(fixture, overrides = {}) {
  return {
    scope: {
      scope_status: 'granted',
      current_state_id: 'state-valid',
      scope_context_version: fixture.run.contextVersion,
      scope_profile_id: fixture.auth.profileId,
      scope_profile_version: 1,
      scope_auth_epoch: 3,
    },
    state: {
      state_id: 'state-valid',
      state_status: 'granted',
      state_profile_id: fixture.auth.profileId,
      state_profile_version: 1,
      state_context_version: fixture.run.contextVersion,
      state_auth_epoch: 3,
      origin_fingerprint: hashPayload(['https://fixture.test']),
      creator_status: 'ended',
      creator_end_reason: 'signed_in',
      creator_summary: 'execute',
      creator_role: 'executor',
      creator_job_id: 'creator-task',
      capture_fencing_token: 7,
      creator_result: {
        sharedAuthCaptureLeader: {
          profileId: fixture.auth.profileId,
          profileVersion: 1,
          contextVersion: fixture.run.contextVersion,
          authEpoch: 3,
          taskId: 'creator-task',
          fencingToken: 7,
        },
      },
      session_id: 'creator-session',
      capture_status: 'consumed',
      capture_gate_session_id: 'creator-session',
      capture_gate_epoch: 3,
      capture_gate_result: 'passed',
      ...overrides,
    },
  };
}

test('review: a creator re-leased under a later fence still publishes the state it captured', async () => {
  const fixture = authProfileFixture();
  // The creator job is now on fence 8; its capture (and marker) is fence 7.
  installSharedStateQueries(
    fixture,
    validSharedState(fixture, { creator_fencing_token: 8 }),
  );
  const work = await fixture.coordinator.work(fixture.scope, fixture.proof);
  assert.equal(work.authStateId, 'state-valid');
  assert.equal(work.captureSharedState, undefined);
  assert.equal(fixture.auth.captureLeader, null, 'no re-election');
});

test('review: a task whose imported state was rejected once signs in by itself', async () => {
  const fixture = authProfileFixture();
  installSharedStateQueries(fixture, validSharedState(fixture));
  fixture.task.result.sharedAuthStateRetryCount = 1;
  const work = await fixture.coordinator.work(fixture.scope, fixture.proof);
  assert.equal(work.authStateId, null);
  assert.equal(work.signIn, true);
  assert.equal(work.captureSharedState, undefined);
  assert.equal(fixture.auth.captureLeader, null);
});

test('review: no further leader after two rejected states or a leader that could not publish', async () => {
  for (const stop of ['revoked', 'capture_failed']) {
    const fixture = authProfileFixture();
    installSharedStateQueries(fixture);
    if (stop === 'revoked') fixture.auth.revokedStates = 2;
    else fixture.auth.captureFailed = true;
    // Even with another (stale) leader marker live, nobody waits for it.
    fixture.auth.captureLeader = {
      profileId: fixture.auth.profileId,
      profileVersion: 1,
      contextVersion: fixture.run.contextVersion,
      authEpoch: 1,
      taskId: 'another-task',
    };
    const work = await fixture.coordinator.work(fixture.scope, fixture.proof);
    assert.equal(work.deferredAuthState, undefined, stop);
    assert.equal(work.signIn, true, stop);
    assert.equal(work.captureSharedState, undefined, stop);
    assert.equal(work.authStateId, null, stop);
    assert.equal(fixture.auth.captureLeader.taskId, 'another-task', stop);
  }
});

function installSharedStateQueries(
  fixture,
  { scope = null, state = null } = {},
) {
  fixture.auth.sharedScope = scope;
  fixture.auth.sharedState = state;
  fixture.auth.captureLeader = null;
  const originalQuery = fixture.client.query.bind(fixture.client);
  const rows = (items = []) => ({ rows: items, rowCount: items.length });
  fixture.client.query = async (sql, params = []) => {
    if (
      sql.includes('SELECT * FROM run_auth_scopes') &&
      sql.includes('FOR UPDATE')
    ) {
      const current = fixture.auth.sharedScope;
      if (!current) return rows();
      return rows([
        {
          status: current.scope_status,
          auth_epoch: current.scope_auth_epoch,
          context_version: current.scope_context_version,
          auth_profile_id: current.scope_profile_id,
          auth_profile_version: current.scope_profile_version,
          current_state_id: current.current_state_id,
        },
      ]);
    }
    if (
      sql.includes('SELECT * FROM run_auth_states WHERE id=$1') &&
      sql.includes('FOR UPDATE')
    ) {
      const current = fixture.auth.sharedState;
      if (!current || current.state_id !== params[0]) return rows();
      return rows([
        {
          id: current.state_id,
          status: current.state_status,
          auth_epoch: current.state_auth_epoch,
          context_version: current.state_context_version,
          auth_profile_id: current.state_profile_id,
          auth_profile_version: current.state_profile_version,
          origin_fingerprint: current.origin_fingerprint,
        },
      ]);
    }
    if (sql.includes("UPDATE run_auth_states SET status='revoked'"))
      return rows();
    if (sql.includes("UPDATE run_auth_scopes SET status='initializing'")) {
      const nextEpoch = (fixture.auth.sharedScope?.scope_auth_epoch ?? 1) + 1;
      fixture.auth.sharedScope = {
        ...fixture.auth.sharedScope,
        scope_status: 'initializing',
        current_state_id: null,
        scope_auth_epoch: nextEpoch,
      };
      return rows([{ auth_epoch: nextEpoch }]);
    }
    if (sql.includes('INSERT INTO audit_log')) return rows();
    if (sql.includes('AS capture_failed'))
      return rows([
        {
          revoked: fixture.auth.revokedStates ?? 0,
          capture_failed: fixture.auth.captureFailed === true,
        },
      ]);
    if (
      sql.includes('FROM run_auth_scopes s') &&
      sql.includes('LEFT JOIN run_auth_states a')
    ) {
      if (!fixture.auth.sharedScope) return rows();
      return rows([
        {
          ...fixture.auth.sharedScope,
          ...(fixture.auth.sharedState ?? {}),
        },
      ]);
    }
    if (sql.includes("j.result->'sharedAuthCaptureLeader'")) {
      const leader = fixture.auth.captureLeader;
      const sameTuple =
        leader &&
        leader.profileId === params[3] &&
        leader.profileVersion === params[4] &&
        leader.contextVersion === params[5] &&
        leader.authEpoch === params[6] &&
        leader.taskId !== params[2];
      return rows(sameTuple ? [{}] : []);
    }
    if (
      sql.includes('UPDATE jobs SET result=COALESCE(result') &&
      sql.includes('$3::jsonb')
    ) {
      const patch = JSON.parse(params[2]);
      Object.assign(fixture.task.result, patch);
      if (patch.sharedAuthCaptureLeader)
        fixture.auth.captureLeader = {
          ...patch.sharedAuthCaptureLeader,
          taskId: fixture.task.id,
        };
      return rows();
    }
    if (sql.startsWith("UPDATE jobs SET status='queued'")) {
      fixture.task.status = 'queued';
      Object.assign(fixture.task.result, JSON.parse(params[2]));
      return rows();
    }
    return originalQuery(sql, params);
  };
}

test('retried cases and reproductions keep the original requiresLogin setting', async () => {
  const fixture = authProfileFixture();
  const definition = fixture.state.cases.get(fixture.task.case_id);
  definition.requiresLogin = false;
  fixture.addAttempt(definition, { job: fixture.task, outcome: 'blocked' });
  fixture.task.status = 'succeeded';
  const retries = await retrySessionCases(
    fixture.client,
    fixture.coordinator,
    fixture.run,
    [fixture.currentCase(definition)],
    [definition.id],
  );
  assert.deepEqual(retries.caseIds, [definition.id]);
  const retryTask = fixture.state.enqueued[0];
  retryTask.status = 'running';
  fixture.bindTask(retryTask);
  const retryWork = await fixture.coordinator.work(
    fixture.scope,
    fixture.proof,
  );
  assert.equal(retryWork.signIn, undefined);
  assert.equal(retryWork.withoutSignIn, true);

  const reproducer = fixture.addJob(definition.id, {
    role: 'reproducer',
    stage: 'reproduce',
    status: 'running',
  });
  fixture.bindTask(reproducer);
  const reproWork = await fixture.coordinator.work(
    fixture.scope,
    fixture.proof,
  );
  assert.equal(reproWork.signIn, undefined);
  assert.equal(reproWork.withoutSignIn, true);
});
