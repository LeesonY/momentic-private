// Triage knowledge draft generation, deduplication, origin persistence, and commitTriage integration.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import {
  ConfigurationRepository,
  hashPayload,
  hashToken,
} from '@localqa/storage';
import {
  KNOWLEDGE_TEXT_MAX_LENGTH,
  KNOWLEDGE_TITLE_MAX_LENGTH,
  buildTriageKnowledgeDraft,
  hasKnowledgeForFinding,
  truncateKnowledgeString,
} from '../dist/knowledgeSuggestions.js';
import { Router } from '../dist/router.js';
import { registerExecutionRoutes } from '../dist/routes/execution.js';

const makeFinding = (patch = {}) => ({
  id: randomUUID(),
  runId: randomUUID(),
  caseIds: [],
  kind: 'functional',
  status: 'suspected',
  title: '取消按钮点击后未弹出二次确认',
  severity: 'medium',
  expected: '弹出放弃修改确认框',
  actual: '直接返回上一页',
  expectedSource: 'inferred',
  reproSteps: ['打开编辑页', '点击取消'],
  evidenceRefs: [],
  reproductionRef: null,
  triageDisposition: 'open',
  version: 1,
  ...patch,
});

test('builds Chinese rule draft for works_as_intended and validates against Knowledge contract', () => {
  const f = makeFinding();
  const draft = buildTriageKnowledgeDraft({
    finding: f,
    disposition: 'works_as_intended',
    reason: '表单无改动时直接返回属于产品设计',
  });
  assert.ok(draft);
  assert.equal(draft.kind, 'rule');
  assert.equal(draft.approved, false);
  assert.equal(draft.title, `符合预期：${f.title}`);
  assert.equal(
    draft.text,
    [
      '以下行为经人工审核确认为产品设计如此，不是缺陷，测试时不要再作为问题报告：',
      '实际表现：直接返回上一页',
      '原以为的期望：弹出放弃修改确认框',
      '审核理由：表单无改动时直接返回属于产品设计',
    ].join('\n'),
  );
  assert.deepEqual(draft.origin, {
    kind: 'triage',
    findingId: f.id,
    runId: f.runId,
  });

  const doc = parseContract('Knowledge', {
    id: randomUUID(),
    projectId: randomUUID(),
    ...draft,
    version: 1,
  });
  assert.deepEqual(doc.origin, draft.origin);
});

test('handles empty or optional actual/expected/reason fields gracefully', () => {
  const f = makeFinding({ actual: '', expected: '   ' });
  const draft = buildTriageKnowledgeDraft({
    finding: { id: f.id, runId: null, title: f.title, actual: f.actual },
    disposition: 'works_as_intended',
    reason: '',
  });
  assert.ok(draft);
  assert.match(draft.text, /实际表现：（无）/);
  assert.match(draft.text, /原以为的期望：（无）/);
  assert.match(draft.text, /审核理由：（无）/);
  assert.equal(draft.origin.runId, null);
});

test('truncates title to 200 chars and text to 20000 chars without splitting surrogate pairs', () => {
  const longTitleFinding = makeFinding({
    title: '长标题测试'.repeat(60),
    actual: '实际内容'.repeat(3000),
    expected: '期望内容'.repeat(3000),
  });
  const draft = buildTriageKnowledgeDraft({
    finding: longTitleFinding,
    disposition: 'works_as_intended',
    reason: '审核说明'.repeat(2000),
  });
  assert.ok(draft);
  assert.equal(draft.title.length, KNOWLEDGE_TITLE_MAX_LENGTH);
  assert.ok(draft.title.startsWith('符合预期：'));
  assert.equal(draft.text.length, KNOWLEDGE_TEXT_MAX_LENGTH);
  assert.ok(
    draft.text.startsWith(
      '以下行为经人工审核确认为产品设计如此，不是缺陷，测试时不要再作为问题报告：',
    ),
  );

  // Surrogate pair boundary: '符合预期：' (5 UTF-16 units) + 150 emoji (300 UTF-16 units)
  // Index 199 falls on a high surrogate (5 + 97*2 = 199); helper must drop lone surrogate.
  const emojiDraft = buildTriageKnowledgeDraft({
    finding: makeFinding({ title: '😀'.repeat(150) }),
    disposition: 'works_as_intended',
    reason: '表情符号截断测试',
  });
  assert.ok(emojiDraft);
  assert.ok(emojiDraft.title.length <= KNOWLEDGE_TITLE_MAX_LENGTH);
  const lastCode = emojiDraft.title.charCodeAt(emojiDraft.title.length - 1);
  assert.ok(lastCode < 0xd800 || lastCode > 0xdbff);
  assert.equal(truncateKnowledgeString('abc', 0), '');

  // Contract validation succeeds on both truncated drafts
  for (const item of [draft, emojiDraft]) {
    parseContract('Knowledge', {
      id: randomUUID(),
      projectId: randomUUID(),
      ...item,
      version: 1,
    });
  }
});

test('returns null for all non-works_as_intended dispositions', () => {
  const f = makeFinding();
  for (const disposition of [
    'open',
    'accepted',
    'duplicate',
    'cannot_reproduce',
    'closed',
  ]) {
    assert.equal(
      buildTriageKnowledgeDraft({
        finding: f,
        disposition,
        reason: '任意理由',
      }),
      null,
    );
  }
});

test('hasKnowledgeForFinding checks current-version origin.findingId accurately', () => {
  const targetId = randomUUID();
  const otherId = randomUUID();
  const runId = randomUUID();

  assert.equal(hasKnowledgeForFinding([], targetId), false);
  assert.equal(
    hasKnowledgeForFinding(
      [
        { origin: null },
        {},
        null,
        { origin: { kind: 'assumption', runId } },
        { origin: { kind: 'triage', findingId: otherId, runId } },
      ],
      targetId,
    ),
    false,
  );
  assert.equal(
    hasKnowledgeForFinding(
      [
        { origin: null },
        { origin: { kind: 'assumption', runId } },
        { origin: { kind: 'triage', findingId: targetId, runId } },
      ],
      targetId,
    ),
    true,
  );
  assert.equal(
    hasKnowledgeForFinding(
      [{ origin: { kind: 'triage', findingId: targetId, runId } }],
      '',
    ),
    false,
  );
});

test('ConfigurationRepository persists origin on createKnowledge and preserves it on updateKnowledge', async () => {
  const projectId = randomUUID();
  const actor = { userId: randomUUID() };
  const runId = randomUUID();
  const store = new Map();

  const client = {
    async query(sql, values = []) {
      if (sql.includes('FROM projects WHERE id=$1')) {
        return { rows: [{ role: 'owner' }] };
      }
      if (sql.startsWith('INSERT INTO knowledge(')) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith('INSERT INTO knowledge_versions(')) {
        const doc = values[3].id ? values[3] : values[4];
        store.set(doc.id, structuredClone(doc));
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('FROM knowledge h JOIN knowledge_versions v')) {
        const doc = store.get(values[1]);
        return doc ? { rows: [{ document: doc }] } : { rows: [] };
      }
      if (sql.startsWith('UPDATE knowledge SET version=version+1')) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.startsWith('INSERT INTO audit_log(')) {
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const repo = new ConfigurationRepository(
    { actor: async (_a, work) => work(client) },
    null,
  );

  const withOrigin = await repo.createKnowledge(actor, projectId, {
    title: '测试假设：默认分页大小 20',
    kind: 'rule',
    text: '列表默认每页展示 20 条记录',
    origin: { kind: 'assumption', runId },
  });
  assert.deepEqual(withOrigin.origin, { kind: 'assumption', runId });
  assert.equal(withOrigin.approved, false);

  const approved = await repo.updateKnowledge(actor, projectId, withOrigin.id, {
    expectedVersion: 1,
    approved: true,
  });
  assert.equal(approved.version, 2);
  assert.equal(approved.approved, true);
  assert.deepEqual(approved.origin, { kind: 'assumption', runId });

  const withoutOrigin = await repo.createKnowledge(actor, projectId, {
    title: '通用术语',
    kind: 'terminology',
    text: '术语说明',
  });
  assert.equal(withoutOrigin.origin, null);
});

test('commitTriage creates draft on works_as_intended, deduplicates, and rolls back savepoint cleanly when forbidden', async () => {
  const router = new Router();
  registerExecutionRoutes(router);

  async function runCommitTriage({
    disposition = 'works_as_intended',
    role = 'operator',
    existingKnowledge = [],
    rlsInsertForbidden = false,
  } = {}) {
    const projectId = randomUUID();
    const runId = randomUUID();
    const userId = randomUUID();
    const previewId = randomUUID();
    const f = makeFinding({ runId, version: 1 });
    const token = 'confirm-token-123';
    const reason = '经产品确认为正常交互';
    const body = {
      expectedVersion: 1,
      disposition,
      reason,
      confirmationToken: token,
    };
    const sqlLog = [];
    const insertedKnowledgeDocs = [];
    const audits = [];

    const client = {
      async query(sql, values = []) {
        sqlLog.push(sql.trim().replace(/\s+/g, ' '));
        if (sql.includes('FROM confirmation_previews WHERE token_hash = $1')) {
          assert.equal(values[0], hashToken(token));
          return {
            rows: [
              {
                id: previewId,
                project_id: projectId,
                finding_id: f.id,
                actor_id: userId,
                expected_version: 1,
                body_hash: hashPayload({
                  expectedVersion: 1,
                  disposition,
                  reason,
                }),
                expires_at: new Date(Date.now() + 60_000),
                consumed_at: null,
              },
            ],
          };
        }
        if (sql.startsWith('UPDATE confirmation_previews SET consumed_at')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('FROM findings WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [
              {
                project_id: projectId,
                run_id: runId,
                version: 1,
                document: f,
              },
            ],
          };
        }
        if (sql.startsWith('UPDATE findings SET version = version + 1')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.startsWith('INSERT INTO triage(')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('SELECT event_seq FROM runs')) {
          return { rows: [{ event_seq: '4' }] };
        }
        if (sql.startsWith('INSERT INTO run_events(')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.startsWith('INSERT INTO audit_log(')) {
          audits.push({ action: values[1], objectId: values[2] });
          return { rowCount: 1, rows: [] };
        }
        if (
          sql === 'SAVEPOINT triage_knowledge_draft' ||
          sql === 'RELEASE SAVEPOINT triage_knowledge_draft' ||
          sql === 'ROLLBACK TO SAVEPOINT triage_knowledge_draft'
        ) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('FROM projects WHERE id=$1')) {
          return { rows: [{ role }] };
        }
        if (sql.includes('FROM knowledge k')) {
          return {
            rows: existingKnowledge.map((doc) => ({ document: doc })),
          };
        }
        if (sql.startsWith('INSERT INTO knowledge(')) {
          if (rlsInsertForbidden) {
            const err = new Error('permission denied for table knowledge');
            err.code = '42501';
            throw err;
          }
          return { rowCount: 1, rows: [] };
        }
        if (sql.startsWith('INSERT INTO knowledge_versions(')) {
          insertedKnowledgeDocs.push(values[3]);
          return { rowCount: 1, rows: [] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const match = router.match('POST', `/api/v1/findings/${f.id}/triage`);
    const ctx = {
      params: { findingId: f.id },
      query: {},
      method: 'POST',
      headers: { cookie: 'session=test-session' },
      body,
      res: { statusCode: 200 },
      api: {
        accountsRepo: {
          authenticate: async () => ({ id: userId, globalRole: 'member' }),
        },
        db: { actor: async (_actor, work) => work(client) },
      },
      actor: null,
      user: null,
    };

    const result = await match.handler(ctx);
    return {
      statusCode: ctx.res.statusCode,
      result,
      findingId: f.id,
      runId,
      projectId,
      sqlLog,
      insertedKnowledgeDocs,
      audits,
    };
  }

  // 1. Authorized works_as_intended creates unapproved knowledge draft + audit
  const created = await runCommitTriage({
    disposition: 'works_as_intended',
    role: 'operator',
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.result.triageDisposition, 'works_as_intended');
  assert.equal(created.insertedKnowledgeDocs.length, 1);
  assert.deepEqual(created.insertedKnowledgeDocs[0].origin, {
    kind: 'triage',
    findingId: created.findingId,
    runId: created.runId,
  });
  assert.equal(created.insertedKnowledgeDocs[0].approved, false);
  assert.ok(created.audits.some((a) => a.action === 'knowledge.created'));
  assert.ok(created.sqlLog.includes('SAVEPOINT triage_knowledge_draft'));
  assert.ok(
    created.sqlLog.includes('RELEASE SAVEPOINT triage_knowledge_draft'),
  );

  // 2. Deduplicates when current-version knowledge already references findingId
  const existingDoc = {
    id: randomUUID(),
    projectId: randomUUID(),
    title: '符合预期：已有草稿',
    kind: 'rule',
    text: '已有内容',
    approved: false,
    version: 1,
    origin: null,
  };
  const dedupFixtureFindingId = randomUUID();
  // Run with matching findingId injected into existingKnowledge via getter
  {
    const projectId = randomUUID();
    const runId = randomUUID();
    const userId = randomUUID();
    const previewId = randomUUID();
    const f = makeFinding({ id: dedupFixtureFindingId, runId, version: 1 });
    const token = 'dedup-token';
    const reason = '重复审核';
    let inserted = 0;
    const client = {
      async query(sql) {
        if (sql.includes('FROM confirmation_previews')) {
          return {
            rows: [
              {
                id: previewId,
                project_id: projectId,
                finding_id: f.id,
                actor_id: userId,
                expected_version: 1,
                body_hash: hashPayload({
                  expectedVersion: 1,
                  disposition: 'works_as_intended',
                  reason,
                }),
                expires_at: new Date(Date.now() + 60_000),
                consumed_at: null,
              },
            ],
          };
        }
        if (sql.includes('FROM findings WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [
              { project_id: projectId, run_id: runId, version: 1, document: f },
            ],
          };
        }
        if (sql.includes('SELECT event_seq FROM runs')) {
          return { rows: [{ event_seq: '1' }] };
        }
        if (sql.includes('FROM projects WHERE id=$1')) {
          return { rows: [{ role: 'owner' }] };
        }
        if (sql.includes('FROM knowledge k')) {
          return {
            rows: [
              {
                document: {
                  ...existingDoc,
                  projectId,
                  origin: { kind: 'triage', findingId: f.id, runId },
                },
              },
            ],
          };
        }
        if (sql.startsWith('INSERT INTO knowledge(')) {
          inserted += 1;
        }
        return { rowCount: 1, rows: [] };
      },
    };
    const match = router.match('POST', `/api/v1/findings/${f.id}/triage`);
    const res = await match.handler({
      params: { findingId: f.id },
      query: {},
      method: 'POST',
      headers: { cookie: 'session=test-session' },
      body: {
        expectedVersion: 1,
        disposition: 'works_as_intended',
        reason,
        confirmationToken: token,
      },
      res: { statusCode: 200 },
      api: {
        accountsRepo: {
          authenticate: async () => ({ id: userId, globalRole: 'member' }),
        },
        db: { actor: async (_actor, work) => work(client) },
      },
      actor: null,
      user: null,
    });
    assert.equal(res.triageDisposition, 'works_as_intended');
    assert.equal(inserted, 0);
  }

  // 3. Lacking knowledge.write (viewer -> FORBIDDEN) rolls back savepoint and triage still succeeds
  const forbidden = await runCommitTriage({
    disposition: 'works_as_intended',
    role: 'viewer',
  });
  assert.equal(forbidden.statusCode, 200);
  assert.equal(forbidden.result.triageDisposition, 'works_as_intended');
  assert.equal(forbidden.insertedKnowledgeDocs.length, 0);
  assert.ok(
    forbidden.sqlLog.includes('ROLLBACK TO SAVEPOINT triage_knowledge_draft'),
  );

  // 4. PostgreSQL RLS 42501 also rolls back savepoint cleanly without poisoning triage
  const rlsDenied = await runCommitTriage({
    disposition: 'works_as_intended',
    role: 'operator',
    rlsInsertForbidden: true,
  });
  assert.equal(rlsDenied.statusCode, 200);
  assert.equal(rlsDenied.result.triageDisposition, 'works_as_intended');
  assert.ok(
    rlsDenied.sqlLog.includes('ROLLBACK TO SAVEPOINT triage_knowledge_draft'),
  );

  // 5. Non-works_as_intended skips knowledge draft savepoint completely
  const accepted = await runCommitTriage({
    disposition: 'accepted',
    role: 'operator',
  });
  assert.equal(accepted.statusCode, 200);
  assert.equal(accepted.result.triageDisposition, 'accepted');
  assert.ok(!accepted.sqlLog.includes('SAVEPOINT triage_knowledge_draft'));
});
