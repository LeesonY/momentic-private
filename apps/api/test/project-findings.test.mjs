// The project findings list: one row per unique problem across runs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  projectFindingCounts,
  projectFindingRows,
  reviewState,
} from '../dist/projectFindings.js';

const finding = (patch = {}) => ({
  id: randomUUID(),
  runId: randomUUID(),
  caseIds: [],
  kind: 'functional',
  status: 'suspected',
  title: '问题',
  severity: 'medium',
  expected: '',
  actual: '',
  expectedSource: 'inferred',
  reproSteps: [],
  evidenceRefs: [],
  reproductionRef: null,
  triageDisposition: 'open',
  version: 1,
  ...patch,
});
const seen = (f, day, title = null) => ({
  finding: f,
  runId: f.runId,
  runCreatedAt: `2026-12-0${day}T08:00:00.000Z`,
  runTitle: title,
});

test('triage maps onto the four review buckets', () => {
  assert.equal(reviewState('open'), 'needs_review');
  assert.equal(reviewState('accepted'), 'open');
  assert.equal(reviewState('closed'), 'fixed');
  assert.equal(reviewState('works_as_intended'), 'dismissed');
  assert.equal(reviewState('cannot_reproduce'), 'dismissed');
  // ZenTao fixed it: fixed, as retests see it; any other resolution is not.
  const issue = (status, resolution) => ({
    system: 'zentao',
    id: '1',
    url: 'http://z/bug-view-1.html',
    status,
    resolution,
    syncedAt: '2026-12-04T00:00:00.000Z',
  });
  assert.equal(reviewState('accepted', issue('resolved', 'fixed')), 'fixed');
  assert.equal(reviewState('open', issue('closed', 'fixed')), 'fixed');
  assert.equal(reviewState('accepted', issue('resolved', 'bydesign')), 'open');
  assert.equal(reviewState('accepted', issue('active', null)), 'open');
  assert.equal(
    reviewState('works_as_intended', issue('resolved', 'fixed')),
    'dismissed',
  );
});

test('later sightings add occurrences; merged duplicates never form rows', () => {
  const original = finding({ triageDisposition: 'accepted', title: '原始' });
  const again = finding({ knownFindingId: original.id });
  const again2 = finding({ knownFindingId: original.id });
  const merged = finding({
    triageDisposition: 'duplicate',
    duplicateOf: original.id,
  });
  const recurrence = finding({ recurrenceOf: original.id, title: '再次出现' });
  const orphan = finding({ knownFindingId: randomUUID(), title: '原始已删' });
  const rows = projectFindingRows([
    seen(again2, 3, '第三版'),
    seen(original, 1),
    seen(again, 2),
    seen(merged, 1),
    seen(recurrence, 4),
    seen(orphan, 2),
  ]);
  assert.deepEqual(
    rows.map((row) => [row.finding.title, row.occurrences, row.reviewState]),
    [
      ['再次出现', 1, 'needs_review'],
      ['原始', 3, 'open'],
      ['原始已删', 1, 'needs_review'],
    ],
  );
  const kept = rows[1];
  assert.equal(kept.finding.id, original.id);
  assert.equal(kept.firstSeenAt, '2026-12-01T08:00:00.000Z');
  assert.equal(kept.lastSeenAt, '2026-12-03T08:00:00.000Z');
  assert.equal(kept.lastSeenRunId, again2.runId);
  assert.equal(kept.lastSeenRunTitle, '第三版');
  assert.deepEqual(projectFindingCounts(rows), {
    needs_review: 2,
    open: 1,
    fixed: 0,
    dismissed: 0,
  });
});
