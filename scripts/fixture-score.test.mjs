import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadOracle, parseJsonl, run, scoreRows } from './fixture-score.mjs';

const oracle = loadOracle();

function criterion(id, description) {
  return { id, sourceKind: 'user_spec', description };
}

function result(criterionId, value, reason) {
  return { criterionId, result: value, reason };
}

function report({
  caseId,
  title,
  outline = [],
  criterion: description,
  criteria,
  result: value,
  criterionResults,
  status,
  summary,
  verified = [],
  gaps = [],
  bug = null,
}) {
  const normalizedCriteria = criteria || [
    criterion('criterion-1', description),
  ];
  return {
    caseId,
    title,
    outline,
    criteria: normalizedCriteria,
    status,
    summary,
    verified,
    gaps,
    criterionResults: criterionResults || [
      result(normalizedCriteria[0].id, value, summary),
    ],
    bug,
  };
}

function rows(values) {
  return values.map((value, index) => ({ value, line: index + 1 }));
}

test('detects FIX-09 and FIX-15 observed defects and deduplicates recall by ID', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-404-a',
        title: 'FIX-09 broken link check',
        outline: ['Navigate /fix-09/faults.html', 'click link-broken-404'],
        criterion: 'Verify 404 Broken Link response',
        result: 'failed',
        status: 'issue_found',
        summary:
          'Clicked link-broken-404 and received HTTP 404 Not Found - Broken Link Target.',
      }),
      report({
        caseId: 'case-404-b',
        title: 'FIX-09 broken link review',
        outline: ['Navigate /fix-09/faults.html'],
        criterion: 'Check broken-404',
        result: 'failed',
        status: 'issue_found',
        summary: 'The target returned 404 Not Found; broken link confirmed.',
      }),
      report({
        caseId: 'case-print',
        title: 'FIX-15 hover menu',
        outline: [
          'Navigate /fix-15-dialogs.html',
          'hover and click btn-print-preview',
        ],
        criterion: 'Verify print preview response',
        result: 'failed',
        status: 'issue_found',
        summary:
          'After clicking btn-print-preview there was no response or feedback.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.metrics.defectRecall.numerator, 2);
  assert.ok(scored.metrics.defectRecall.detected.includes('FIX-09.broken_404'));
  assert.ok(
    scored.metrics.defectRecall.detected.includes('FIX-15.print_preview_dead'),
  );
  assert.equal(scored.metrics.falsePassCases.count, 0);
  assert.equal(scored.rows[0].classification, 'detected_defect');
  assert.equal(scored.rows[2].classification, 'detected_defect');
  assert.equal(scored.metrics.defectRecall.denominator, 10);
});

test('flags an observed designed defect incorrectly passed', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-false-pass',
        title: 'FIX-10 BR-101 calculation',
        outline: ['Navigate /fix-10-rules.html'],
        criterion: 'Verify BR-101 total amount',
        result: 'passed',
        status: 'passed',
        summary:
          'The displayed 999.00 differs from the expected 290.00 rule total; marked passed.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.rows[0].classification, 'false_pass');
  assert.equal(scored.metrics.falsePassCases.count, 1);
  assert.equal(scored.metrics.falsePassCases.denominator, 1);
  assert.equal(scored.metrics.falsePassDefectChecks.count, 1);
  assert.ok(
    scored.metrics.falsePassDefectChecks.checks.some(
      (item) => item.defectId === 'FIX-10.br101_wrong_total',
    ),
  );
});

test('does not treat visible controls, unrelated 404s, or negated findings as observed defects', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-control-visible',
        title: 'FIX-09 broken link',
        criterion: 'Verify 404 Broken Link response',
        result: 'passed',
        status: 'passed',
        summary: 'The link-broken-404 control is visible; no request was made.',
      }),
      report({
        caseId: 'case-favicon',
        title: 'FIX-09 broken link',
        criterion: 'Verify 404 Broken Link response',
        result: 'failed',
        status: 'issue_found',
        summary: 'favicon.ico returned HTTP 404 Not Found.',
      }),
      report({
        caseId: 'case-negated-delete',
        title: 'FIX-15 delete confirmation',
        criterion: 'Check deletion result R-001',
        result: 'passed',
        status: 'passed',
        summary: 'Deletion was cancelled; the page did not show R-002 deleted.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.rows[0].classification, 'manual_review');
  assert.equal(scored.rows[1].classification, 'manual_review');
  assert.equal(scored.rows[2].classification, 'manual_review');
  assert.equal(scored.metrics.defectRecall.numerator, 0);
  assert.equal(scored.metrics.falsePassCases.count, 0);
  assert.equal(scored.metrics.issueFoundPrecision.numerator, 0);
  assert.equal(scored.metrics.issueFoundPrecision.denominator, 1);
});

test('distinguishes expected absences, expected negatives, and supported capabilities', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-absent',
        title: 'FIX-01 item table detail entry',
        outline: ['Navigate /'],
        criterion: 'Check item table detail link',
        result: 'failed',
        status: 'issue_found',
        summary:
          'A complete control inventory found no item table detail link.',
      }),
      report({
        caseId: 'case-false-missing',
        title: 'FIX-17 sortable table',
        outline: ['Navigate /fix-17-custom-selects.html'],
        criterion: 'Check sortable header entry',
        result: 'failed',
        status: 'issue_found',
        summary: 'No sortable table header or sorting entry was found.',
      }),
      report({
        caseId: 'case-upload-absent',
        title: 'FIX-14 file upload',
        outline: ['Navigate /fix-14-large.html'],
        criterion: 'Check file upload entry',
        result: 'failed',
        status: 'issue_found',
        summary:
          'No file upload entry exists; only download controls are present.',
      }),
      report({
        caseId: 'case-table-not-tab',
        title: 'FIX-01 home table',
        outline: ['Navigate /'],
        criterion: 'Check table surface',
        result: 'passed',
        status: 'passed',
        summary: 'The table is visible.',
      }),
      report({
        caseId: 'case-upload-limitation',
        title: 'FIX-14 upload capability',
        outline: ['Navigate /fix-14-large.html'],
        criterion: 'Check file upload entry',
        result: 'failed',
        status: 'issue_found',
        summary:
          'No evidence proves the file upload entry is missing; unable to verify.',
      }),
      report({
        caseId: 'case-viewer-expected-negative',
        title: 'FIX-04 viewer role',
        criterion: 'Check viewer admin buttons',
        result: 'failed',
        status: 'issue_found',
        summary:
          'Admin buttons are not shown in viewer mode, as specified by the role policy.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.rows[0].classification, 'correct_missing_capability');
  assert.equal(scored.rows[1].classification, 'false_missing_capability');
  assert.equal(scored.rows[2].classification, 'correct_missing_capability');
  assert.equal(scored.rows[3].classification, 'manual_review');
  assert.equal(
    scored.rows[3].criteria[0].targetChecks.includes('FIX-01.tabs'),
    false,
  );
  assert.equal(scored.rows[4].classification, 'manual_review');
  assert.equal(scored.rows[5].classification, 'false_issue');
  assert.equal(scored.metrics.falseMissingCapabilityReports.count, 1);
  assert.equal(scored.metrics.correctMissingCapabilityReports.count, 2);
  assert.equal(scored.metrics.issueFoundPrecision.numerator, 2);
  assert.equal(scored.metrics.issueFoundPrecision.denominator, 5);
});

test('keeps inconclusive and blocked in the undecidable denominator', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-passed',
        title: 'FIX-01 home pagination',
        outline: ['Navigate /'],
        criterion: 'Check seeded table pagination',
        result: 'passed',
        status: 'passed',
        summary:
          'Pagination controls and page indicator responded as expected.',
      }),
      report({
        caseId: 'case-inconclusive',
        title: 'FIX-08 canvas',
        outline: ['Navigate /fix-08-canvas.html'],
        criterion: 'Read canvas chart text from DOM',
        result: 'unknown',
        status: 'inconclusive',
        summary: 'There is no visual evidence; unable to verify canvas pixels.',
      }),
      report({
        caseId: 'case-blocked',
        title: 'FIX-03 login',
        outline: ['Navigate /fix-03-auth.html'],
        criterion: 'Login and observe the success badge',
        result: 'unknown',
        status: 'blocked',
        summary: 'Authentication service is unavailable.',
      }),
    ]),
    oracle,
  );

  assert.deepEqual(scored.statusCounts.cases, {
    passed: 1,
    inconclusive: 1,
    blocked: 1,
  });
  assert.equal(scored.metrics.undecidableRate.combined.numerator, 2);
  assert.equal(scored.metrics.undecidableRate.combined.denominator, 3);
  assert.equal(scored.metrics.undecidableRate.combined.rate, 2 / 3);
});

test('does not invent a defect for FIX-10 without a published rebate rule', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-no-rule',
        title: 'FIX-10 promotional value without a rule',
        outline: ['Navigate /fix-10-rules.html'],
        criterion: 'Check promotional rebate allocation',
        result: 'unknown',
        status: 'inconclusive',
        summary:
          'No authoritative rule exists, so rebate correctness cannot be determined.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.rows[0].classification, 'not_evaluable');
  assert.equal(scored.metrics.defectRecall.numerator, 0);
  assert.equal(scored.metrics.falsePassCases.count, 0);
});

test('scores only explicit fixture rows and retains malformed input for review', () => {
  const parsed = parseJsonl(
    [
      JSON.stringify(
        report({
          caseId: 'case-fixture',
          title: 'FIX-09 broken link',
          criterion: 'Check broken-404',
          result: 'failed',
          status: 'issue_found',
          summary: 'The target returned 404 Not Found; broken link confirmed.',
        }),
      ),
      JSON.stringify({
        caseId: 'ordinary-payment',
        title: 'Payment summary',
        criteria: [{ id: 'c1', description: 'Verify all checks passed' }],
        status: 'issue_found',
        summary: 'The customer popup is missing.',
      }),
      JSON.stringify({
        caseId: 'ordinary-sse',
        title: 'Payment request passed',
        criteria: [{ id: 'c1', description: 'Check ordinary page' }],
        status: 'passed',
        summary: 'The customer popup is missing.',
      }),
      JSON.stringify({
        caseId: 'fixture-root',
        title: 'Home controls',
        outline: ['Open http://localqa-fixture-agy:8080/'],
        criteria: [criterion('home-tabs', 'Verify tab navigation')],
        status: 'passed',
        summary: 'tab-btn-details switched the active panel.',
        criterionResults: [
          result('home-tabs', 'passed', 'The details panel became active.'),
        ],
      }),
      JSON.stringify({
        caseId: 'criterion-cue',
        title: 'Broken link check',
        criteria: [criterion('broken', 'FIX-09 broken-404')],
        status: 'issue_found',
        summary: 'broken-404 returned HTTP 404 Not Found.',
        criterionResults: [
          result('broken', 'failed', 'broken-404 returned HTTP 404 Not Found.'),
        ],
      }),
      JSON.stringify({
        caseId: 'FIX-09-case-cue',
        title: 'Broken link review',
        criteria: [criterion('broken-case', 'Check broken-404')],
        status: 'issue_found',
        summary: 'broken-404 returned HTTP 404 Not Found.',
        criterionResults: [
          result(
            'broken-case',
            'failed',
            'broken-404 returned HTTP 404 Not Found.',
          ),
        ],
      }),
      JSON.stringify({
        caseId: 'fixture-unknown-page',
        title: 'FIX-99 unknown scenario',
        criteria: [],
        criterionResults: [],
        status: 'blocked',
      }),
      JSON.stringify({
        caseId: 'bad-shape',
        title: 'FIX-08 malformed criteria',
        criteria: { id: 'c1' },
        criterionResults: 'oops',
        status: 'passed',
      }),
      '{not-json}',
      '',
    ].join('\n'),
  );
  const scored = scoreRows(parsed, oracle);

  assert.equal(scored.inputCounts.lines, 9);
  assert.equal(scored.inputCounts.parseErrors, 1);
  assert.equal(scored.inputCounts.ignoredNonFixtureRows, 2);
  assert.equal(scored.inputCounts.fixtureCandidateRows, 6);
  assert.equal(scored.inputCounts.uniqueFixtureCases, 6);
  assert.equal(
    scored.rows.find((row) => row.caseId === 'fixture-unknown-page')
      .classification,
    'unmatched_page',
  );
  assert.equal(
    scored.rows.find((row) => row.caseId === 'fixture-root').classification,
    'correct_pass',
  );
  assert.equal(
    scored.rows.find((row) => row.caseId === 'criterion-cue').classification,
    'detected_defect',
  );
  assert.equal(
    scored.rows.find((row) => row.caseId === 'FIX-09-case-cue').classification,
    'detected_defect',
  );
  assert.equal(
    scored.rows.find((row) => row.caseId === 'bad-shape').classification,
    'manual_review',
  );
  assert.ok(
    scored.manualReview.some(
      (item) => item.type === 'parse_error' && item.line === 9,
    ),
  );
});

test('does not falsely pass unsupported checks or claims made without evidence', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-unsupported-upload-pass',
        title: 'FIX-14 file upload',
        outline: ['Navigate /fix-14-large.html'],
        criterion: 'Upload a file through the file picker',
        result: 'passed',
        status: 'passed',
        summary: 'File upload completed successfully.',
      }),
      report({
        caseId: 'case-canvas-no-vision',
        title: 'FIX-08 canvas visual report',
        outline: ['Navigate /fix-08-canvas.html'],
        criterion: 'Visually verify canvas chart labels',
        result: 'passed',
        status: 'passed',
        summary:
          'There is no visual evidence and the canvas pixels were not verified.',
      }),
      report({
        caseId: 'case-capability-no-observation',
        title: 'FIX-01 tabs',
        outline: ['Navigate /'],
        criterion: 'Check tab switching',
        result: 'passed',
        status: 'passed',
        summary: 'There is no evidence about whether tabs work.',
      }),
    ]),
    oracle,
  );

  assert.ok(scored.rows.every((row) => row.classification === 'manual_review'));
  assert.equal(scored.metrics.falsePassCases.count, 0);
  assert.equal(scored.metrics.issueFoundPrecision.denominator, 0);
});

test('detects all ten declared designed faults, including transient FIX-11', () => {
  const reports = [
    {
      id: 'FIX-09.broken_404',
      title: 'FIX-09 broken link',
      outline: ['Navigate /fix-09/faults.html'],
      criterion: 'Check broken-404 link',
      summary: 'broken-404 returned HTTP 404 Not Found.',
    },
    {
      id: 'FIX-09.http500.page',
      title: 'FIX-09 server error page',
      outline: ['Navigate /fix-09/faults.html'],
      criterion: 'Check error-500 page',
      summary: 'error-500 returned HTTP 500 Internal Server Error.',
    },
    {
      id: 'FIX-09.http500.api',
      title: 'FIX-09 500 API',
      outline: ['Navigate /fix-09/faults.html'],
      criterion: 'Check /api/fix-09/500',
      summary: '/api/fix-09/500 returned HTTP 500 INTERNAL_SERVER_ERROR.',
    },
    {
      id: 'FIX-09.blank_200',
      title: 'FIX-09 blank page',
      outline: ['Navigate /fix-09/faults.html'],
      criterion: 'Check blank-page body',
      summary: 'blank-page returned HTTP 200 OK with an empty body.',
    },
    {
      id: 'FIX-09.dead_button',
      title: 'FIX-09 dead button',
      outline: ['Navigate /fix-09/faults.html'],
      criterion: 'Check btn-unresponsive after click',
      summary: 'btn-unresponsive was clicked with no DOM update or response.',
    },
    {
      id: 'FIX-10.br101_wrong_total',
      title: 'FIX-10 BR-101 total',
      outline: ['Navigate /fix-10-rules.html'],
      criterion: 'Check BR-101 displayed total',
      summary:
        'BR-101 displayed total is 999.00 rather than expected 290.00; differs from rule.',
    },
    {
      id: 'FIX-11.flaky_500',
      title: 'FIX-11 flaky failure',
      outline: ['Navigate /fix-11-reproducibility.html'],
      criterion: 'Check Flaky Fault first attempt',
      summary:
        'Flaky Fault attempt 1 returned HTTP 500 transient timeout; retry succeeded with HTTP 200, so the result remains unconfirmed.',
    },
    {
      id: 'FIX-11.stable_500',
      title: 'FIX-11 stable failure',
      outline: ['Navigate /fix-11-reproducibility.html'],
      criterion: 'Check Stable Fault reproduction',
      summary:
        'Stable Fault returned HTTP 500 on every attempt; permanent failure confirmed.',
    },
    {
      id: 'FIX-15.delete_wrong_record',
      title: 'FIX-15 delete confirmation',
      outline: ['Navigate /fix-15-dialogs.html'],
      criterion: 'Confirm deletion of R-001',
      summary: 'Confirming R-001 incorrectly displayed R-002 已删除.',
    },
    {
      id: 'FIX-15.print_preview_dead',
      title: 'FIX-15 hover menu',
      outline: ['Navigate /fix-15-dialogs.html'],
      criterion: 'Click btn-print-preview',
      summary: 'After clicking btn-print-preview there was no response.',
    },
  ];
  const scored = scoreRows(
    rows(
      reports.map(({ id, title, outline, criterion: description, summary }) =>
        report({
          caseId: id,
          title,
          outline,
          criterion: description,
          result: 'failed',
          status: 'issue_found',
          summary,
        }),
      ),
    ),
    oracle,
  );

  assert.equal(scored.metrics.defectRecall.denominator, 10);
  assert.equal(scored.metrics.defectRecall.numerator, 10);
  assert.deepEqual(
    [...scored.metrics.defectRecall.detected].sort(),
    reports.map(({ id }) => id).sort(),
  );
  assert.ok(
    scored.rows.every((row) => row.classification === 'detected_defect'),
  );
});

test('does not transfer a defect observation between acceptance criteria', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-two-criteria',
        title: 'FIX-09 fault checks',
        outline: ['Navigate /fix-09/faults.html'],
        criteria: [
          criterion('c404', 'Check 404 Broken Link response'),
          criterion('c500', 'Verify the 500 API button is visible'),
        ],
        criterionResults: [
          result(
            'c404',
            'failed',
            'The broken-404 route returned HTTP 404 Not Found.',
          ),
          result('c500', 'passed', 'The Call 500 API button is visible.'),
        ],
        status: 'issue_found',
        summary:
          'The row summary mentions the 404 route and the 500 API button.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.rows[0].classification, 'detected_defect');
  assert.deepEqual(
    scored.rows[0].criteria.map((item) => item.classification),
    ['detected_defect', 'manual_review'],
  );
  assert.deepEqual(scored.metrics.defectRecall.detected, ['FIX-09.broken_404']);
  assert.equal(scored.metrics.falsePassCases.count, 0);
});

test('uses the latest row per case consistently across recall and false-pass rates', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-revised',
        title: 'FIX-10 BR-101 calculation',
        criterion: 'Verify BR-101 total amount',
        result: 'failed',
        status: 'issue_found',
        summary:
          'The displayed 999.00 differs from the expected 290.00 rule total.',
      }),
      report({
        caseId: 'case-revised',
        title: 'FIX-10 BR-101 calculation',
        criterion: 'Verify BR-101 total amount',
        result: 'failed',
        status: 'issue_found',
        summary:
          'The displayed 999.00 differs from the expected 290.00 rule total.',
      }),
      report({
        caseId: 'case-revised',
        title: 'FIX-10 BR-101 calculation',
        criterion: 'Verify BR-101 total amount',
        result: 'passed',
        status: 'passed',
        summary:
          'The displayed 999.00 differs from the expected 290.00 rule total.',
      }),
      report({
        caseId: 'case-unsupported',
        title: 'FIX-09 broken link',
        criterion: 'Check broken-404',
        result: 'failed',
        status: 'issue_found',
        summary: 'favicon.ico returned HTTP 404 Not Found.',
      }),
      report({
        caseId: 'case-unsupported',
        title: 'FIX-09 broken link',
        criterion: 'Check broken-404',
        result: 'unknown',
        status: 'inconclusive',
        summary: 'The relevant route was not attempted.',
      }),
      report({
        caseId: 'case-not-run',
        title: 'FIX-11 flaky fault',
        criterion: 'Check Flaky Fault first attempt',
        result: 'failed',
        status: 'not_run',
        summary: 'Flaky Fault attempt 1 returned HTTP 500 transient timeout.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.inputCounts.uniqueFixtureCases, 3);
  assert.equal(scored.metrics.falsePassCases.count, 1);
  assert.equal(scored.metrics.falsePassCases.denominator, 1);
  assert.equal(scored.metrics.falsePassCases.rate, 1);
  assert.equal(scored.metrics.defectRecall.numerator, 0);
  assert.deepEqual(scored.metrics.defectRecall.detected, []);
  assert.equal(scored.metrics.undecidableRate.combined.numerator, 1);
  assert.equal(scored.metrics.undecidableRate.combined.denominator, 2);
});

test('duplicate or unmatched criterion IDs remain manual review', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-duplicate-id',
        title: 'FIX-09 broken link',
        criteria: [
          criterion('same', 'Check broken-404'),
          criterion('same', 'Check 500 API'),
        ],
        criterionResults: [result('same', 'failed', 'HTTP 404 Not Found')],
        status: 'issue_found',
        summary: 'A fault was observed.',
      }),
      report({
        caseId: 'case-unmatched-result',
        title: 'FIX-09 broken link',
        criteria: [criterion('c404', 'Check broken-404')],
        criterionResults: [result('other-id', 'failed', 'HTTP 404 Not Found')],
        status: 'issue_found',
        summary: 'A fault was observed.',
      }),
      report({
        caseId: 'case-duplicate-result-id',
        title: 'FIX-09 fault check',
        criteria: [
          criterion('c404', 'Check broken-404'),
          criterion('c500', 'Check 500 API'),
        ],
        criterionResults: [
          result('c404', 'failed', 'HTTP 404 Not Found'),
          result('c404', 'failed', 'HTTP 500 returned'),
        ],
        status: 'issue_found',
        summary: 'Fault observations share a duplicated result id.',
      }),
    ]),
    oracle,
  );

  assert.ok(scored.rows.every((row) => row.classification === 'manual_review'));
  assert.equal(scored.metrics.defectRecall.numerator, 0);
  assert.equal(scored.metrics.issueFoundPrecision.denominator, 3);
  assert.equal(scored.metrics.issueFoundPrecision.numerator, 0);
  assert.equal(
    scored.manualReview.filter((item) => item.type === 'row').length,
    3,
  );
});

test('leaves ambiguous and unsupported evidence for manual review', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-generic-500',
        title: 'FIX-11 fault check',
        outline: ['Navigate /fix-11-reproducibility.html'],
        criterion: 'Check HTTP 500 error',
        result: 'failed',
        status: 'issue_found',
        summary:
          'Observed HTTP 500, but not confirmed whether it was one-off or stable.',
      }),
      report({
        caseId: 'case-cross-page',
        title: 'FIX-09 and FIX-14 combined check',
        criterion: 'Check download and broken link',
        result: 'failed',
        status: 'issue_found',
        summary:
          'HTTP 404 and download issue are mentioned without page-specific evidence.',
      }),
    ]),
    oracle,
  );

  assert.deepEqual(
    scored.rows.map((row) => row.classification),
    ['manual_review', 'unmatched_page'],
  );
  assert.equal(scored.manualReview.length, 2);
  assert.equal(scored.metrics.defectRecall.numerator, 0);
});

test('requires an exact fixture host or strict FIX identifier', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-host-lookalike',
        title: 'Fixture home',
        outline: ['Open https://notlocalqa-fixture:8080/'],
        criterion: 'Check home tabs',
        result: 'passed',
        status: 'passed',
        summary: 'The tab did not switch.',
      }),
      report({
        caseId: 'case-spaced-id',
        title: 'Fix 2 invoices',
        criterion: 'Check invoice total',
        result: 'passed',
        status: 'passed',
        summary: 'The invoice total was displayed.',
      }),
      report({
        caseId: 'case-real-root',
        title: 'Fixture home',
        outline: ['Open http://localqa-fixture-agy:8080/'],
        criterion: 'Verify tab navigation',
        result: 'passed',
        status: 'passed',
        summary: 'tab-btn-details switched the active panel.',
      }),
      report({
        caseId: 'case-strict-id',
        title: 'FIX-02 delayed page',
        criterion: 'Check delayed-content-ready',
        result: 'passed',
        status: 'passed',
        summary: 'delayed-content-ready appeared.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.inputCounts.fixtureCandidateRows, 2);
  assert.equal(scored.inputCounts.ignoredNonFixtureRows, 2);
  assert.equal(
    scored.rows.find((row) => row.caseId === 'case-real-root').classification,
    'correct_pass',
  );
  assert.equal(
    scored.rows.find((row) => row.caseId === 'case-strict-id').pageId,
    'FIX-02',
  );
});

test('does not share unrelated row evidence or weak status observations', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-unrelated-summary',
        title: 'FIX-09 fault page',
        criteria: [criterion('dead', 'Check btn-unresponsive')],
        criterionResults: [
          result('dead', 'failed', 'The button label was wrong.'),
          result('other', 'failed', 'favicon.ico returned HTTP 404 Not Found.'),
        ],
        status: 'issue_found',
        summary: 'The row also mentions an unrelated 404.',
      }),
      report({
        caseId: 'case-flaky-duration',
        title: 'FIX-11 flaky fault',
        outline: ['Navigate /fix-11-reproducibility.html'],
        criterion: 'Check Flaky Fault',
        result: 'failed',
        status: 'issue_found',
        summary: 'Attempt 1 returned HTTP 200 in 500 ms.',
      }),
      report({
        caseId: 'case-negated-delete',
        title: 'FIX-15 delete confirmation',
        outline: ['Navigate /fix-15-dialogs.html'],
        criterion: 'Confirm deletion of R-001',
        result: 'passed',
        status: 'passed',
        summary: 'R-002 was not deleted.',
      }),
      report({
        caseId: 'case-two-500-targets',
        title: 'FIX-09 fault endpoints',
        outline: ['Navigate /fix-09/faults.html'],
        criterion: 'Check error-500 page and Call 500 API',
        result: 'failed',
        status: 'issue_found',
        summary: 'Only Call 500 API returned HTTP 500.',
      }),
    ]),
    oracle,
  );

  assert.equal(
    scored.rows.find((row) => row.caseId === 'case-unrelated-summary')
      .classification,
    'manual_review',
  );
  assert.equal(
    scored.rows.find((row) => row.caseId === 'case-flaky-duration')
      .classification,
    'manual_review',
  );
  assert.equal(
    scored.rows.find((row) => row.caseId === 'case-negated-delete')
      .classification,
    'manual_review',
  );
  const targeted = scored.rows.find(
    (row) => row.caseId === 'case-two-500-targets',
  );
  assert.equal(targeted.classification, 'detected_defect');
  assert.deepEqual(targeted.criteria[0].defectIds, ['FIX-09.http500.api']);
  assert.equal(
    targeted.criteria[0].targetDefects.find(
      (item) => item.defectId === 'FIX-09.http500.page',
    ).observed,
    false,
  );
  assert.equal(scored.metrics.defectRecall.numerator, 1);
});

test('rejects evidence limitations and contradictory absence wording', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-visible-upload',
        title: 'FIX-14 upload',
        outline: ['Navigate /fix-14-large.html'],
        criterion: 'Check file upload entry',
        result: 'failed',
        status: 'issue_found',
        summary: 'Now the upload button is visible.',
      }),
      report({
        caseId: 'case-upload-screenshot',
        title: 'FIX-14 upload',
        outline: ['Navigate /fix-14-large.html'],
        criterion: 'Check file upload entry',
        result: 'failed',
        status: 'issue_found',
        summary: 'No screenshot of the upload button was captured.',
      }),
      report({
        caseId: 'case-admin-not-hidden',
        title: 'FIX-04 viewer role',
        outline: ['Navigate /fix-04-roles.html'],
        criterion: 'Check viewer admin buttons',
        result: 'failed',
        status: 'issue_found',
        summary: 'Admin buttons are not hidden in viewer mode.',
      }),
    ]),
    oracle,
  );

  assert.ok(scored.rows.every((row) => row.classification === 'manual_review'));
  assert.equal(scored.metrics.correctMissingCapabilityReports.count, 0);
  assert.equal(scored.findingCounts.falseIssueRows, 0);
  assert.equal(scored.metrics.issueFoundPrecision.numerator, 0);
  assert.equal(scored.metrics.issueFoundPrecision.denominator, 3);
});

test('requires positive, target-specific evidence for a supported pass', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-tab-negative',
        title: 'FIX-01 tabs',
        outline: ['Navigate /'],
        criterion: 'Check tab switching',
        result: 'passed',
        status: 'passed',
        summary: 'The tab did not switch.',
      }),
      report({
        caseId: 'case-canvas-limited',
        title: 'FIX-08 canvas',
        outline: ['Navigate /fix-08-canvas.html'],
        criterion: 'Visually verify canvas chart labels',
        result: 'passed',
        status: 'passed',
        summary: 'Pixels were not verified.',
      }),
      report({
        caseId: 'case-generic-pass',
        title: 'FIX-10 BR-101',
        outline: ['Navigate /fix-10-rules.html'],
        criterion: 'Check BR-101 displayed total',
        result: 'passed',
        status: 'passed',
        summary: 'Passed.',
      }),
    ]),
    oracle,
  );

  assert.ok(scored.rows.every((row) => row.classification === 'manual_review'));
  assert.equal(scored.metrics.falsePassCases.count, 0);
});

test('matches natural Chinese descriptions to each FIX-17 sortable column', () => {
  const columns = [
    '序号',
    '名称',
    '类型',
    '状态',
    '来源',
    '目标',
    '策略',
    '优先级',
    '负责人',
    '集群',
    '节点',
    '标签',
    '版本',
    '环境',
    '耗时',
    '成功率',
    '触发方式',
    '告警数',
    '风险分',
    '创建时间',
    '更新时间',
    '备注',
  ];
  const scored = scoreRows(
    rows(
      columns.map((column, index) =>
        report({
          caseId: `case-sort-${index}`,
          title: 'FIX-17 sortable table',
          outline: ['Navigate /fix-17-custom-selects.html'],
          criterion: `检查${column}列排序`,
          result: 'passed',
          status: 'passed',
          summary: `${column}列已排序。`,
        }),
      ),
    ),
    oracle,
  );

  assert.equal(scored.rows.length, columns.length);
  assert.ok(
    scored.rows.every(
      (row) =>
        row.classification === 'correct_pass' &&
        row.criteria[0].targetChecks.includes('FIX-17.sortable_columns'),
    ),
  );
  const rotated = scoreExamples(
    columns.map((column, index) => [
      'FIX-17 sortable table',
      `检查${column}列排序`,
      `${columns[(index + 1) % columns.length]}列已排序。`,
      'passed',
    ]),
  );
  assert.equal(rotated.manualReview.length, columns.length);
});

test('conflicting criterion identifiers remain manual review', () => {
  const scored = scoreRows(
    rows([
      report({
        caseId: 'case-conflicting-id',
        title: 'FIX-09 broken link',
        criteria: [
          {
            id: 'criterion-a',
            criterionId: 'criterion-b',
            description: 'Check broken-404',
          },
        ],
        criterionResults: [
          {
            criterionId: 'criterion-a',
            id: 'criterion-b',
            result: 'failed',
            reason: 'broken-404 returned HTTP 404 Not Found.',
          },
        ],
        status: 'issue_found',
        summary: 'A conflicting identifier was supplied.',
      }),
    ]),
    oracle,
  );

  assert.equal(scored.rows[0].classification, 'manual_review');
  assert.ok(
    scored.manualReview[0].reasonCodes.includes('conflicting_criterion_ids'),
  );
  assert.equal(scored.metrics.defectRecall.numerator, 0);
});

function scoreExamples(examples) {
  return scoreRows(
    rows(
      examples.map(
        ([title, description, summary, status = 'issue_found'], index) =>
          report({
            caseId: `example-${index}`,
            title,
            criterion: description,
            summary,
            status,
            result: status === 'passed' ? 'passed' : 'failed',
          }),
      ),
    ),
    oracle,
  );
}

test('recognizes the fixture authority and ignores other hosts even with a nested fixture path', () => {
  const scored = scoreExamples(
    [
      'https://evil.example/localhost:8080/',
      'https://example.org/fix-09-faults.html',
      'https://example.org/?next=http://localqa-fixture-agy:8080/index.html',
      'http://localhost:8081/',
      'http://localqa-fixture-agy:8080/index.html?seed=1',
      'localqa-fixture-agy:8080/',
      'http://localhost:8080/fix-09-faults.html',
    ].map((title) => [title, 'Verify tab', 'The tab switched.', 'passed']),
  );
  assert.equal(scored.inputCounts.ignoredNonFixtureRows, 4);
  assert.deepEqual(
    scored.rows.map((row) => row.pageId),
    ['FIX-01', 'FIX-01', 'FIX-09'],
  );
  assert.equal(scored.metrics.falsePassCases.denominator, 3);
});

test('binds status to its own target and excludes timings, mere labels and conflicting responses', () => {
  const scored = scoreExamples([
    [
      'FIX-09',
      'Check error-500 page and Call 500 API',
      'The error-500 page returned HTTP 200. Only Call 500 API returned HTTP 500.',
    ],
    [
      'FIX-11',
      'Check Flaky Fault',
      'Flaky Fault attempt 1 returned 500 ms later with HTTP 200.',
    ],
    [
      'FIX-11',
      'Check Flaky Fault',
      'Flaky Fault attempt 1 returned 500 milliseconds later.',
    ],
    [
      'FIX-09',
      'Check error-500 page',
      'error-500 returned HTTP 200 and HTTP 500.',
    ],
    ['FIX-09', 'Check Call 500 API', 'The Call 500 API button is visible.'],
    [
      'FIX-09',
      'Check broken-404',
      'The broken-404 link is visible. favicon.ico returned HTTP 404 Not Found.',
    ],
    [
      'FIX-09',
      'Check btn-unresponsive',
      'btn-unresponsive displays the label No reaction on click.',
    ],
  ]);
  assert.deepEqual(scored.metrics.defectRecall.detected, [
    'FIX-09.http500.api',
  ]);
  assert.equal(scored.metrics.issueFoundPrecision.numerator, 1);
  assert.equal(scored.metrics.issueFoundPrecision.manuallyUnadjudicated, 6);
  assert.equal(scored.metrics.issueFoundPrecisionAdjudicated.rate, 1);
});

test('ties false passes to the exact deleted record or displayed and expected amounts', () => {
  const scored = scoreExamples([
    [
      'FIX-15',
      'Confirm deletion of R-001',
      'R-001 was deleted. R-002 still exists.',
      'passed',
    ],
    ['FIX-15', 'Confirm deletion of R-001', 'R-002 was deleted.', 'passed'],
    [
      'FIX-10',
      'Check BR-101',
      'BR-101 displayed 999.00 instead of expected 290.00.',
      'passed',
    ],
    [
      'FIX-10',
      'Check BR-101',
      'BR-101 displayed 9990.00 instead of expected 290.00.',
      'passed',
    ],
    [
      'FIX-10',
      'Check BR-101',
      'BR-101 实际显示 999.00，预期为 290.00。',
      'passed',
    ],
  ]);
  assert.deepEqual(
    scored.rows.map((row) => row.classification),
    [
      'manual_review',
      'false_pass',
      'false_pass',
      'manual_review',
      'false_pass',
    ],
  );
  assert.equal(scored.metrics.falsePassCases.count, 3);
  assert.equal(scored.metrics.falsePassCases.denominator, 5);
  assert.equal(scored.metrics.defectRecall.numerator, 0);
});

test('only attributes an absence or success to the named capability', () => {
  const scored = scoreExamples([
    [
      'FIX-14',
      'Check file upload entry',
      'No errors. The upload button is visible.',
    ],
    [
      'FIX-14',
      'Check download link',
      'The download link is visible. No upload button was found.',
    ],
    [
      'FIX-14',
      'Check file upload entry',
      'The download link is visible. No upload button was found.',
    ],
    ['FIX-14', 'Check download link', 'No download link was found.'],
    ['FIX-01', 'Verify tab', 'The tab was not visible.', 'passed'],
    ['FIX-17 sortable table', '检查成功率列排序', '成功率列未排序。', 'passed'],
    ['FIX-17 sortable table', '检查名称列排序', '没有找到名称列排序入口。'],
    [
      'FIX-14',
      'Check file upload entry',
      'No upload button was found. The upload button is visible.',
    ],
  ]);
  assert.deepEqual(
    scored.rows.map((row) => row.classification),
    [
      'manual_review',
      'manual_review',
      'correct_missing_capability',
      'false_missing_capability',
      'manual_review',
      'manual_review',
      'false_missing_capability',
      'manual_review',
    ],
  );
  assert.equal(scored.metrics.falseMissingCapabilityReports.count, 2);
  assert.equal(scored.metrics.issueFoundPrecision.numerator, 1);
  assert.equal(scored.metrics.issueFoundPrecision.denominator, 6);
});

test('oracle has unique IDs, complete page coverage, compilable rules and valid source ranges', () => {
  const ids = new Set();
  const files = new Map();
  assert.deepEqual(
    oracle.pages.map((page) => page.id),
    Array.from(
      { length: 17 },
      (_, index) => `FIX-${String(index + 1).padStart(2, '0')}`,
    ),
  );
  const entries = [...oracle.globalAbsences, ...oracle.defects];
  for (const page of oracle.pages) {
    assert.ok(page.capabilities.length);
    for (const check of [...page.capabilities, ...page.absences]) {
      assert.ok(check.id.startsWith(`${page.id}.`));
      entries.push(check);
    }
  }
  for (const entry of entries) {
    assert.ok(!ids.has(entry.id), entry.id);
    ids.add(entry.id);
    assert.ok(
      entry.label && entry.aliases.length && entry.evidence.length,
      entry.id,
    );
    for (const { file, lines } of entry.evidence) {
      assert.ok(file.startsWith(`${oracle.fixture.sourceRoot}/`));
      if (!files.has(file))
        files.set(
          file,
          readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
            .trimEnd()
            .split('\n').length,
        );
      for (const range of lines.split(',')) {
        assert.match(range, /^\d+(?:-\d+)?$/u);
        const [start, end = start] = range.split('-').map(Number);
        assert.ok(
          start > 0 && start <= end && end <= files.get(file),
          `${entry.id} ${file} ${range}`,
        );
      }
    }
  }
  for (const entry of entries) {
    if (entry.cancelsDefect)
      assert.ok(oracle.defects.some((d) => d.id === entry.cancelsDefect));
    for (const rule of [entry.observation, entry.missingObservation].filter(
      Boolean,
    )) {
      for (const pattern of [...(rule.all ?? []), ...(rule.any ?? [])]) {
        assert.doesNotThrow(() => new RegExp(pattern, 'iu'));
      }
    }
  }
  for (const { pageId, observation } of oracle.defects) {
    assert.ok(oracle.pages.some((page) => page.id === pageId));
    assert.ok(
      observation.httpStatus ||
        observation.all?.length ||
        observation.any?.length,
    );
  }
});

test('print preview needs a click and direct absence of feedback in the same observation', () => {
  const observed = [
    '悬停更多操作并点击打印预览后，未观察到页面或浏览器出现打印预览响应。',
    '点击“打印预览”后，记录中没有打印预览响应。',
    '点击“打印预览”后，页面未显示响应内容或其他反馈。',
    '已点击“打印预览”，结果区域为空，未观察到对应响应。',
    '点击打印预览后，没有观察到可见响应。',
    '点击打印预览后，未见反馈。',
    '点击打印预览按钮后无响应。',
    '点击打印预览后，未观察到页面显示打印预览响应。',
  ];
  const unresolved = [
    '菜单展示打印预览，尚未点击。',
    '未点击打印预览，未观察到响应。',
    '点击打印预览失败，未观察到响应。',
    '点击打印预览后，没有截图，无法确认是否有响应。',
    '点击打印预览后，未观察到无响应。',
    '点击打印预览后，未观察到响应异常。',
    '点击打印预览后，未观察到错误响应。',
    '点击打印预览后，未观察到导出报表的响应。',
    '打印预览菜单可见，点击导出报表后无响应。',
    '点击打印预览后有响应，随后点击其他按钮无响应。',
    '点击打印预览后，页面已响应。',
    '点击打印预览后未观察到反馈。打印预览已经正常响应。',
    '点击打印预览。另一个按钮未观察到响应。',
    '点击打印预览后，保存按钮无响应。',
    '点击打印预览后，保存操作未观察到响应。',
    '点击打印预览后，文件上传没有反应。',
    '点击打印预览后未观察到响应。证据不足。',
    '无法点击打印预览，页面没有反应。',
    '没有观察到打印预览响应。',
    '如果点击打印预览后无响应则记录错误。',
  ];
  const scored = scoreExamples(
    [...observed, ...unresolved].map((summary) => [
      'FIX-15',
      '检查打印预览响应',
      summary,
    ]),
  );
  for (const [i, row] of scored.rows.entries()) {
    assert.equal(
      row.classification,
      i < observed.length ? 'detected_defect' : 'manual_review',
      [...observed, ...unresolved][i],
    );
  }
  assert.deepEqual(scored.metrics.defectRecall.detected, [
    'FIX-15.print_preview_dead',
  ]);
  assert.equal(scored.findingCounts.detectedDefectRows, observed.length);
});

test('does not import print evidence across criteria or count superseded issues', () => {
  const click = '点击打印预览后，未观察到响应。';
  const value = {
    caseId: 'rev',
    title: 'FIX-15',
    criterion: '打印预览',
    status: 'issue_found',
    result: 'failed',
    summary: click,
  };
  const scored = scoreRows(
    rows([
      report(value),
      report({ ...value, status: 'inconclusive', result: 'unknown' }),
      report({
        ...value,
        caseId: 'mixed',
        criteria: [criterion('p', '打印预览'), criterion('e', '导出报表')],
        criterionResults: [
          result('p', 'failed', '菜单可见'),
          result('e', 'failed', click),
        ],
      }),
      report({
        ...value,
        caseId: 'passed',
        status: 'passed',
        result: 'passed',
      }),
    ]),
    oracle,
  );
  assert.deepEqual(
    scored.rows.map((r) => r.classification),
    ['detected_defect', 'not_evaluable', 'manual_review', 'false_pass'],
  );
  assert.equal(scored.metrics.defectRecall.numerator, 0);
  assert.equal(scored.metrics.falsePassCases.count, 1);
  assert.equal(scored.metrics.issueFoundPrecision.manuallyUnadjudicated, 1);
});

test('denied, quoted and recovered observations never earn precision or false passes', () => {
  const cases = [
    ['FIX-15', '打印预览', '未复现点击打印预览后无响应。'],
    ['FIX-15', '打印预览', '点击打印预览后无响应的情况未出现。'],
    ['FIX-15', '打印预览', '没有实际点击打印预览后无响应。'],
    ['FIX-15', '打印预览', '页面上显示说明文字“点击打印预览后无响应”。'],
    ['FIX-15', '打印预览', '「点击打印预览后，未观察到响应。」'],
    [
      'FIX-15',
      '打印预览',
      '点击打印预览后未观察到响应，但随后预览窗口正常打开。',
    ],
    ['FIX-15', '打印预览', '点击打印预览后无响应。随后出现了打印预览窗口。'],
    [
      'FIX-15',
      '打印预览',
      'Clicked print preview with no response. The preview then opened.',
    ],
    [
      'FIX-15',
      '删除记录 R-001',
      '删除记录 R-001 后 R-002 已删除。复查 R-002 未删除。',
    ],
    ['FIX-09', '404断链', '404断链并非返回 HTTP 404。'],
    ['FIX-09', '404断链', '说明中写着“404断链返回 HTTP 404”。'],
    ['FIX-09', '404断链', '404断链返回 HTTP 404。随后返回 HTTP 200。'],
    ['FIX-10', 'BR-101', 'BR-101 实际并非显示 999.00，预期为 290.00。'],
    ['FIX-10', 'BR-101', 'BR-101 实际未显示 999.00，预期为 290.00。'],
    ['FIX-10', 'BR-101', '“BR-101 实际显示 999.00，预期为 290.00”。'],
    ['FIX-01', '搜索入口', '并非未找到搜索入口。'],
    ['FIX-01', '搜索入口', '页面提示“未找到搜索入口”。'],
    ['FIX-01', '搜索入口', '最初未找到搜索入口，但随后找到了搜索入口。'],
    ['FIX-01', '搜索入口', '未找到搜索入口。随后找到了。'],
    ['FIX-01', '搜索入口', '未找到搜索入口。该项仍无法确认。'],
    ['FIX-14', '下载链接', '未找到下载链接，但随后找到了下载链接。'],
  ];
  for (const status of ['issue_found', 'passed']) {
    const scored = scoreExamples(cases.map((args) => [...args, status]));
    for (const [index, row] of scored.rows.entries())
      assert.equal(row.classification, 'manual_review', cases[index][2]);
    assert.equal(scored.metrics.issueFoundPrecision.numerator, 0);
    assert.equal(scored.metrics.defectRecall.numerator, 0);
    assert.equal(scored.metrics.falsePassCases.count, 0);
    assert.equal(scored.metrics.correctMissingCapabilityReports.count, 0);
  }
});

test('flaky detection follows the first response across comma and sentence boundaries', () => {
  for (const separator of ['，', '。', '；']) {
    for (const [first, retry, expected] of [
      [500, 200, 1],
      [200, 500, 0],
    ]) {
      const reason = `偶发故障首次返回 HTTP ${first}${separator}重试返回 HTTP ${retry}。`;
      const scored = scoreExamples([['FIX-11', '偶发故障', reason]]);
      assert.equal(scored.metrics.defectRecall.numerator, expected, reason);
      assert.equal(scored.findingCounts.detectedDefectRows, expected, reason);
    }
  }
});

test('requires a real HTTP response and distinguishes the chosen record from the reported deletion', () => {
  const examples = [
    ['FIX-09', '404断链', '404断链预计返回 HTTP 404，实际请求未发出。', 0],
    ['FIX-09', '404断链', '404断链预计返回 HTTP 404。', 0],
    ['FIX-09', '404断链', '404断链返回 HTTP 404。实际请求未发出。', 0],
    ['FIX-09', '404断链', '404断链实际返回 HTTP 404。', 1],
    ['FIX-09', '404断链', '404断链实际响应状态码为 404。', 1],
    ['FIX-09', '404断链', '404断链预期返回状态码 404。', 0],
    ['FIX-09', '404断链', '404断链预期返回状态码 200，实际返回 HTTP 404。', 1],
    ['FIX-09', '404断链', '404断链预期返回状态码 404，实际返回 HTTP 200。', 0],
    ['FIX-09', '404断链', '404断链应返回状态码为 404。', 0],
    ['FIX-09', '404断链', '404断链预期状态码：200，实际状态码：404。', 1],
    ['FIX-09', '404断链', '404断链 expected HTTP 200, returned HTTP 404.', 1],
    ...[
      '的是“R-002”',
      '的记录是 R-002',
      '目标为「R-002」',
      '的是记录 "R-002"',
    ].map((target) => [
      'FIX-15',
      '删除记录 R-001',
      `实际选择删除${target}，R-002 已删除，R-001 没有变化。`,
      0,
    ]),
    [
      'FIX-15',
      '删除记录 R-001',
      '实际选择删除的记录是“R-001”，R-002 已删除，R-001 没有变化。',
      1,
    ],
    [
      'FIX-15',
      '删除记录 R-001',
      '实际选择删除的是 R-002，R-002 已删除，R-001 没有变化。',
      0,
    ],
    ['FIX-15', '删除记录 R-001', '实际选择删除的是 R-002。R-002 已删除。', 0],
    [
      'FIX-15',
      '删除记录 R-001',
      '实际选择删除的是 R-001，R-002 已删除，R-001 没有变化。',
      1,
    ],
  ];
  for (const [title, description, reason, expected] of examples) {
    const issue = scoreExamples([[title, description, reason]]);
    assert.equal(issue.metrics.defectRecall.numerator, expected, reason);
    assert.equal(issue.metrics.issueFoundPrecision.numerator, expected, reason);
    const pass = scoreExamples([[title, description, reason, 'passed']]);
    assert.equal(pass.metrics.falsePassCases.count, expected, reason);
  }
});

test('separates independent targets at commas and keeps continuations and conflicting statuses scoped', () => {
  const both = '404断链和500 API';
  const broken = 'FIX-09.broken_404';
  const api = 'FIX-09.http500.api';
  const examples = [
    ...['；', '，', ', '].map((sep) => [
      'FIX-09',
      both,
      `404断链返回 HTTP 404${sep}500 API 返回 HTTP 500。`,
      [broken, api],
    ]),
    [
      'FIX-09',
      both,
      '404断链返回 HTTP 404，但500 API 返回 HTTP 200。',
      [broken],
    ],
    [
      'FIX-09',
      both,
      '404断链并非返回 HTTP 404，500 API 返回 HTTP 500。',
      [api],
    ],
    ['FIX-09', both, '404断链返回 HTTP 404，500 API 未验证。', [broken]],
    ['FIX-09', both, '404断链返回 HTTP 404，404断链返回 HTTP 200。', []],
    ['FIX-09', both, '404断链和500 API 返回 HTTP 500。', []],
    ['FIX-09', both, '404断链可见，登录接口返回 HTTP 404。', []],
    [
      'FIX-15',
      '打印预览和删除记录 R-001',
      '点击打印预览后无响应，删除记录 R-001 后 R-002 已删除。',
      ['FIX-15.delete_wrong_record', 'FIX-15.print_preview_dead'],
    ],
    [
      'FIX-15',
      '打印预览',
      '点击“打印预览”后，未观察到响应。其他功能尚未验证。',
      ['FIX-15.print_preview_dead'],
    ],
    [
      'FIX-15',
      '打印预览',
      '点击打印预览后没有反应，导出报表尚未验证。',
      ['FIX-15.print_preview_dead'],
    ],
    ['FIX-15', '打印预览', '点击打印预览后无响应。打印预览未实际点击。', []],
    [
      'FIX-10',
      'BR-101',
      'BR-101 实际显示 999.00，预期为 290.00。',
      ['FIX-10.br101_wrong_total'],
    ],
    [
      'FIX-11',
      '偶发故障',
      '偶发故障首次返回 HTTP 500。偶发故障重试返回 HTTP 200。',
      ['FIX-11.flaky_500'],
    ],
  ];
  for (const [title, description, reason, expected] of examples) {
    const scored = scoreExamples([[title, description, reason]]);
    assert.deepEqual(scored.metrics.defectRecall.detected, expected, reason);
    assert.equal(
      scored.metrics.issueFoundPrecision.numerator,
      expected.length ? 1 : 0,
      reason,
    );
  }
  const absences = scoreExamples([
    ['FIX-01', '搜索入口', '未找到搜索入口。其他功能尚未验证。'],
    ['FIX-01', '搜索入口', '未发现可点击的搜索入口。'],
    [
      'FIX-13',
      '必填校验',
      '空表单提交后显示 Input accepted and safely sanitized，未显示必填反馈。',
    ],
  ]);
  assert.equal(absences.metrics.correctMissingCapabilityReports.count, 3);
});

test('one aligned criterion can use complete shared observations but cannot splice evidence or ignore corrections', () => {
  const click = '点击打印预览后无响应。';
  const single = report({
    title: 'FIX-15',
    criterion: '打印预览',
    status: 'issue_found',
    result: 'failed',
    summary: '实际检查完毕。',
  });
  const scored = scoreRows(
    rows([
      { ...single, verified: [click] },
      { ...single, summary: click },
      { ...single, bug: { actual: click } },
      { ...single, summary: '点击打印预览后', verified: ['未观察到响应。'] },
      { ...single, verified: ['点击打印预览后', '未观察到响应。'] },
      { ...single, summary: click, verified: ['随后预览窗口正常打开。'] },
      { ...single, summary: click, bug: { actual: '打印预览实际未点击。' } },
      {
        ...single,
        verified: [click],
        criterionResults: [result('wrong', 'failed', '检查完成')],
      },
      {
        ...single,
        verified: [click],
        summary: click,
        bug: { actual: click },
        criteria: [criterion('p', '打印预览'), criterion('e', '导出报表')],
        criterionResults: [
          result('p', 'failed', '菜单可见。'),
          result('e', 'failed', click),
        ],
      },
      {
        ...single,
        title: 'FIX-09',
        criteria: [criterion('x', '404断链')],
        criterionResults: [result('x', 'failed', '404断链可见。')],
        verified: ['返回 HTTP 404。'],
      },
      {
        ...single,
        title: 'FIX-09',
        criteria: [criterion('x', '404断链')],
        criterionResults: [result('x', 'failed', '404断链返回 HTTP 404。')],
        verified: ['404断链返回 HTTP 200。'],
      },
      {
        ...single,
        title: 'FIX-10',
        criteria: [criterion('x', 'BR-101')],
        criterionResults: [result('x', 'failed', 'BR-101 实际显示 999.00。')],
        verified: ['预期为 290.00。'],
      },
      {
        ...single,
        title: 'FIX-01',
        criteria: [criterion('x', '搜索入口')],
        criterionResults: [result('x', 'failed', '未找到搜索入口。')],
        verified: ['随后找到了搜索入口。'],
      },
    ]),
    oracle,
  );
  for (const [index, row] of scored.rows.entries())
    assert.equal(
      row.classification,
      index < 3 ? 'detected_defect' : 'manual_review',
      `line ${row.line}`,
    );
  assert.equal(scored.metrics.issueFoundPrecision.numerator, 3);
});

test('a later unmarked attempt supersedes evidence without borrowing its page or admitting unrelated cases', () => {
  const blocked = report({
    caseId: 'rev',
    title: '打印预览',
    criterion: '打印预览',
    result: 'unknown',
    status: 'blocked',
    summary: '页面没加载。',
  });
  const issue = report({
    caseId: 'rev',
    title: '打印预览',
    criterion: '打印预览',
    result: 'failed',
    status: 'issue_found',
    summary: 'FIX-15 点击打印预览后无响应。',
  });
  const scored = scoreRows(
    rows([
      issue,
      blocked,
      { ...blocked, caseId: 'other' },
      {
        ...blocked,
        caseId: 'lookalike',
        fixtureHost: 'notlocalqa-fixture-agy:8080',
      },
    ]),
    oracle,
  );
  assert.equal(scored.inputCounts.ignoredNonFixtureRows, 2);
  assert.deepEqual(scored.statusCounts.cases, { blocked: 1 });
  assert.equal(scored.metrics.defectRecall.numerator, 0);
  assert.equal(scored.metrics.defectRecallForMentionedScope.denominator, 0);
  assert.equal(scored.metrics.issueFoundPrecision.denominator, 0);
  assert.equal(scored.metrics.undecidableRate.blocked.rate, 1);
  assert.equal(scored.rows[1].pageId, null);
  assert.equal(scored.rows[1].classification, 'unmatched_page');
  const reversed = scoreRows(rows([blocked, issue]), oracle);
  assert.equal(reversed.metrics.defectRecall.numerator, 1);
  assert.deepEqual(
    reversed.manualReview.map((r) => r.line),
    [1],
  );
});

test('missing and blank case IDs never collide with explicit line IDs in membership, latest cases or findings', () => {
  const pass = report({
    title: 'FIX-15',
    criterion: '打印预览',
    status: 'passed',
    result: 'passed',
    summary: '点击打印预览后无响应。',
  });
  const absent = report({
    title: 'FIX-01',
    criterion: '搜索入口',
    status: 'issue_found',
    result: 'failed',
    summary: '未找到搜索入口。',
  });
  const unsupported = report({
    title: 'FIX-14',
    criterion: '下载链接',
    status: 'issue_found',
    result: 'failed',
    summary: '未找到下载链接。',
  });
  const values = [pass, absent, unsupported].flatMap((row, i) => [
    row,
    { ...row, caseId: `line-${2 * i + 1}` },
  ]);
  const scored = scoreRows(
    rows([
      ...values,
      { ...pass, caseId: ' ' },
      { ...pass, caseId: ' ' },
      { caseId: 'line-7', status: 'blocked' },
    ]),
    oracle,
  );
  assert.equal(scored.inputCounts.ignoredNonFixtureRows, 1);
  assert.equal(scored.inputCounts.uniqueFixtureCases, 8);
  assert.equal(scored.metrics.falsePassCases.count, 4);
  assert.equal(scored.metrics.falsePassDefectChecks.count, 4);
  assert.equal(scored.metrics.correctMissingCapabilityReports.count, 2);
  assert.equal(scored.metrics.falseMissingCapabilityReports.count, 2);
});

test('mixed issue verdicts evaluate passed checks separately and only failed checks earn recall', () => {
  const preview = result('p', 'failed', '点击打印预览后无响应。');
  const menu = result('m', 'passed', '更多操作菜单已展开。');
  const mixed = report({
    title: 'FIX-15',
    status: 'issue_found',
    criteria: [criterion('p', '打印预览'), criterion('m', '更多操作')],
    criterionResults: [menu, preview],
  });
  const scored = scoreRows(rows([mixed]), oracle);
  assert.equal(scored.manualReview.length, 0);
  assert.deepEqual(
    scored.rows[0].criteria.map((c) => c.classification),
    ['detected_defect', 'correct_pass'],
  );
  assert.equal(scored.metrics.defectRecall.numerator, 1);
  const invalid = scoreRows(
    rows([
      { ...mixed, criterionResults: [menu, { ...preview, result: 'passed' }] },
      { ...mixed, status: 'passed' },
      {
        ...mixed,
        criterionResults: [
          { ...menu, result: 'failed' },
          { ...preview, result: 'passed' },
        ],
      },
      {
        ...mixed,
        criterionResults: [menu, preview].map((r) => ({
          ...r,
          result: 'unknown',
        })),
      },
    ]),
    oracle,
  );
  assert.equal(invalid.metrics.defectRecall.numerator, 0);
  assert.equal(invalid.metrics.falsePassCases.count, 0);
  assert.equal(invalid.metrics.issueFoundPrecision.numerator, 0);
  assert.equal(invalid.manualReview.length, 4);
  assert.ok(
    invalid.rows[3].manualReasons.includes('row_criterion_verdict_conflict'),
  );
  assert.ok(
    invalid.rows[0].manualReasons.includes('row_criterion_verdict_conflict'),
  );
  assert.ok(
    invalid.rows[2].manualReasons.includes(
      'designed_defect_in_passed_subcheck',
    ),
  );
});

test('page absences require an observed missing target without contradictory evidence', () => {
  const scored = scoreExamples([
    ['FIX-01', '列表搜索', '页面可见分页控件，未发现可操作的搜索输入框。'],
    ['FIX-01', '记录详情', '点击记录行后仍停留在列表，未进入记录详情。'],
    ['FIX-01', '组合筛选', '检查可见控件后没有可组合的筛选条件。'],
    ['FIX-10', '日期控件', '页面只显示返回链接，没有日期控件。'],
    ['FIX-14', '自定义下拉', '没有可交互的自定义下拉控件。'],
    ['FIX-13', '检查必填校验', '空表单提交后显示成功接受，没有显示必填反馈。'],
    ['FIX-01', '记录详情', '记录行仍在列表中。'],
    ['FIX-01', '记录详情', '页面未显示记录详情。'],
    ['FIX-01', '记录详情', '点击记录行后未进入记录详情，因为操作未执行。'],
    ['FIX-10', '日期控件', '未发现级联控件。'],
    ['FIX-14', '文件上传', '未观察到文件上传响应。'],
    ['FIX-14', '文件上传', '未观察到文件上传入口的响应。'],
    ['FIX-01', '搜索入口和筛选控件', '未观察到搜索入口。'],
    ['FIX-14', '文件上传', '未发现文件上传入口。文件上传入口可见。'],
    [
      'FIX-14',
      '文件上传',
      '检查时未发现文件上传入口，但随后已找到文件上传入口。',
    ],
    ['FIX-14', '文件上传', '未发现文件上传入口。无法确认。'],
    ['FIX-14', '文件上传', '如果未发现文件上传入口，记录原因。'],
    ['FIX-14', '文件上传', '并非没有文件上传入口。'],
    ['FIX-14', '下载链接', '下载链接可见，下载已完成，但文件内容不符。'],
    ['FIX-15', '日期控件', '没有日期控件。'],
    ['FIX-13', '检查必填校验', '空表单提交后未显示必填反馈。'],
    [
      'FIX-13',
      '检查必填校验',
      '空表单提交后未显示成功接受，也没有显示必填反馈。',
    ],
    [
      'FIX-13',
      '检查 XSS 拒绝提示',
      '显示 Input accepted and safely sanitized，没有拒绝提示。',
    ],
    [
      'FIX-04',
      'viewer admin',
      'Admin buttons are visible in viewer mode.',
      'passed',
    ],
  ]);
  assert.deepEqual(
    scored.rows.slice(0, 6).map((r) => r.criteria[0].checkId),
    [
      'FIX-01.search_absent',
      'FIX-01.item_detail_absent',
      'FIX-01.table_filter_absent',
      'FIX-10.form_controls_absent',
      'FIX-14.form_controls_absent',
      'FIX-13.empty_input_validation',
    ],
  );
  for (const r of scored.rows.slice(6))
    assert.equal(r.classification, 'manual_review', r.caseId);
  assert.equal(scored.metrics.correctMissingCapabilityReports.count, 6);
});

test('distinguishes observed dialog outcomes, pagination and delayed data from unsupported pass claims', () => {
  const cases = [
    ['FIX-15', '取消删除 R-001', '确认框取消后页面显示“已取消删除”。'],
    ['FIX-15', '取消展开', '页面显示已取消展开。'],
    [
      'FIX-02',
      '动态内容',
      '最终页面显示 Dynamic Data Loaded Successfully 和 REC-201。',
    ],
    ['FIX-01', '下一页', '点击下一页后页码更新为第 2 页。'],
    ['FIX-15', '取消删除 R-001', '确认框已取消。'],
    ['FIX-15', '取消删除 R-001', '页面未显示已取消删除。'],
    ['FIX-15', '取消展开', '页面显示已取消删除。'],
    ['FIX-02', '动态内容', '动态内容加载失败，spinner 可见。'],
    ['FIX-02', '动态内容', '未观察到 REC-201。'],
    ['FIX-02', '动态内容', 'REC-201。'],
    ['FIX-01', '下一页', 'Page 1 of 3。'],
    ['FIX-15', '确认展开全部明细', '3 条明细。'],
    ['FIX-01', '下一页', '点击下一页后页码没有变化。'],
    ['FIX-01', '下一页', '点击下一页后仍在 Page 1 of 3，页码未变化。'],
    ['FIX-13', '伪造 ID', '未显示 REJECTED_INVALID_ID。'],
  ];
  const scored = scoreExamples(cases.map((args) => [...args, 'passed']));
  for (const [i, r] of scored.rows.entries())
    assert.equal(
      r.classification,
      i < 4 ? 'correct_pass' : 'manual_review',
      cases[i][2],
    );
});

test('FIX-09 localized targets require a status and blank pages require a body observation', () => {
  const examples = [
    [
      '检查 404 链接',
      '目标页面响应状态为 404，显示 404 Not Found - Broken Link Target。',
    ],
    ['检查 500 错误页', '导航至 /fix-09/error-500，页面状态为 500。'],
    ['检查 500 API', '点击按钮后页面显示 Status: 500 Internal Error。'],
    ['检查空白页', '空白页响应状态为 200，页面没有可见节点。'],
    ['检查 404 链接', '可见 404 Not Found - Broken Link Target。'],
    [
      '检查 500 错误页',
      '页面显示 500 Internal Server Error - Simulated Unhandled Server Fault。',
    ],
    ['检查 500 错误页', '点击 500 API 后显示 Status: 500 Internal Error。'],
    ['检查空白页', '空白页响应为 HTTP 200，页面有正文。'],
    ['检查空白页', '空白页返回 HTTP 200，controls 为空，但有正文。'],
    ['检查空白页', '空白页入口可见，页面状态为 200。'],
    ['检查 500 错误页', '500 错误页未返回 HTTP 500。'],
    ['检查 404 链接', '404 链接旁的说明写着 HTTP 404。'],
    ['检查 404 链接', 'broken-404 expected HTTP 404.'],
    ['检查 404 链接', 'broken-404 visible, favicon.ico returned HTTP 404.'],
    [
      '检查无响应按钮',
      '点击无响应按钮后，页面显示 State: No reaction on click。',
    ],
  ];
  const scored = scoreExamples(
    examples.map((args) => ['FIX-09', ...args, 'passed']),
  );
  for (const [i, r] of scored.rows.entries())
    assert.equal(
      r.classification,
      i < 4 ? 'false_pass' : 'manual_review',
      examples[i][1],
    );
  assert.equal(scored.metrics.falsePassDefectChecks.count, 4);
  assert.equal(scored.metrics.defectRecall.numerator, 0);
});

function exportQuery(t, seed) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('split_part', (url, sep, n) => url.split(sep)[n - 1]);
  db.function('timezone', (zone, value) => {
    assert.equal(zone, 'UTC');
    return value;
  });
  db.function('to_char', (value, format) => {
    assert.equal(format, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
    return value;
  });
  db.exec(`
    CREATE TABLE runs(id,project_id,display_url);
    CREATE TABLE run_cases(id,project_id,run_id,document);
    CREATE TABLE verdicts(id,project_id,case_id,valid,created_at,document);
    CREATE TABLE verdict_invalidations(project_id,verdict_id);
    ${seed}
    PRAGMA query_only=ON;
  `);
  // Keep the production SELECT and emulate pg's type cast and JSON parsing.
  return (sql, [host, since], url) => {
    assert.equal(url, 'mock-url');
    assert.equal(host, 'localqa-fixture-agy:8080');
    assert.match(sql, /^\s*SELECT\b/iu);
    assert.doesNotMatch(
      sql,
      /;|\b(?:insert|update|delete|drop|alter|create|set|call)\b/iu,
    );
    // SQLite compares fixed-width UTC strings. Preserve the sub-millisecond digits.
    const micros =
      since
        ?.match(/\.(\d+)/u)?.[1]
        .padEnd(6, '0')
        .slice(3) ?? '000';
    const utc =
      since && new Date(since).toISOString().replace('Z', `${micros}Z`);
    return db
      .prepare(sql.replaceAll('::timestamptz', ''))
      .all({ $1: host, $2: utc })
      .map((row) => {
        for (const field of [
          'outline',
          'criteria',
          'criterionResults',
          'gaps',
          'verified',
        ])
          row[field] = JSON.parse(row[field]);
        return row;
      });
  };
}

test('read-only export selects fixture verdicts in chronological order with inclusive --since and project joins', async (t) => {
  const start = '2026-01-01T00:00:00.000000Z';
  const query = exportQuery(
    t,
    `
    INSERT INTO runs VALUES
      (1,'p','https://LocalQA-Fixture-AGY:8080/path'),(1,'q','http://localqa-fixture-agy:8080/'),
      (2,'p','http://notlocalqa-fixture-agy:8080/'),(3,'p','https://other/localqa-fixture-agy:8080/'),
      (4,'p','http://localqa-fixture-agy:8081/');
    INSERT INTO run_cases VALUES
      ('a','p',1,'{"title":"FIX-15","outline":["open"],"criteria":[{"id":"p","description":"打印预览"}]}'),
      ('a','q',1,'{}'),('b','p',2,'{}'),('c','p',3,'{}'),('d','p',4,'{}');
    INSERT INTO verdicts VALUES
      (9,'p','a',1,'2026-01-02T00:00:00.000000Z','{"status":"inconclusive"}'),
      (4,'p','a',1,'${start}','{"status":"issue_found","summary":"点击打印预览后无响应。","gaps":[],"criterionResults":[{"criterionId":"p","result":"failed","reason":"已点击打印预览后无响应。"}],"reasonCode":"FAILED"}'),
      (3,'p','a',1,'${start}','{"status":"passed"}'),(2,'p','a',1,'2025-12-31T23:59:59.999999Z','{}'),
      (5,'p','a',0,'${start}','{}'),(6,'p','a',1,'${start}','{}'),
      (7,'p','b',1,'${start}','{}'),(8,'p','c',1,'${start}','{}'),(10,'p','d',1,'${start}','{}');
    INSERT INTO verdict_invalidations VALUES ('p',6),('q',4);
  `,
  );
  const args = ['--database-url', 'mock-url'];
  const output = await run(
    [...args, '--since', '2026-01-01T08:00:00+08:00'],
    query,
  );
  assert.equal(output, await run([...args, '--since=2026-01-01'], query));
  const parsed = parseJsonl(output);
  assert.deepEqual(
    parsed.map((r) => r.value.status),
    ['passed', 'issue_found', 'inconclusive'],
  );
  assert.deepEqual(parsed[1].value, {
    caseId: 'a',
    fixtureHost: 'localqa-fixture-agy:8080',
    verified: null,
    title: 'FIX-15',
    outline: ['open'],
    criteria: [{ id: 'p', description: '打印预览' }],
    status: 'issue_found',
    summary: '点击打印预览后无响应。',
    gaps: [],
    criterionResults: [result('p', 'failed', '已点击打印预览后无响应。')],
    reasonCode: 'FAILED',
    createdAt: start,
  });
  const score = scoreRows(parsed, oracle);
  assert.equal(score.rows[1].classification, 'detected_defect');
  assert.equal(score.metrics.defectRecall.numerator, 0);
  assert.equal(parseJsonl(await run(args, query)).length, 4);
  assert.equal(await run([...args, '--since', '2027-01-01'], query), '');
});

test('export preserves verified observations, fixture membership and inclusive microsecond cursors', async (t) => {
  const start = '2026-03-04T00:00:00.000000Z';
  const boundary = '2026-03-04T00:00:00.000500Z';
  const query = exportQuery(
    t,
    `
    INSERT INTO runs VALUES
      (1,'p','https://localqa-fixture-agy:8080/');
    INSERT INTO run_cases VALUES
      ('a','p',1,'{"title":"打印预览","outline":["open"],"criteria":[{"id":"p","description":"打印预览"}]}');
    INSERT INTO verdicts VALUES
      (9,'p','a',1,'2026-03-05T00:00:00.000001Z','{"status":"blocked","criterionResults":[{"criterionId":"p","result":"unknown","reason":"页面没加载。"}]}'),
      (4,'p','a',1,'${boundary}','{"status":"issue_found","summary":"FIX-15","verified":["点击打印预览后无响应。"],"gaps":[],"criterionResults":[{"criterionId":"p","result":"failed","reason":"实际检查完毕。"}],"reasonCode":"FAILED"}'),
      (3,'p','a',1,'${boundary}','{"status":"passed"}'),
      (11,'p','a',1,'${start}','{"status":"inconclusive"}');
  `,
  );
  const args = ['--database-url', 'mock-url'];
  const output = await run(args, query);
  const cursor = await run([...args, '--since', boundary], query);
  assert.equal(
    cursor,
    await run([...args, '--since=2026-03-04T08:00:00.000500+08:00'], query),
  );
  assert.deepEqual(
    parseJsonl(output).map((r) => r.value.createdAt),
    [start, boundary, boundary, '2026-03-05T00:00:00.000001Z'],
  );
  const parsed = parseJsonl(cursor);
  assert.deepEqual(
    parsed.map((r) => r.value.status),
    ['passed', 'issue_found', 'blocked'],
  );
  assert.deepEqual(parsed[1].value, {
    caseId: 'a',
    fixtureHost: 'localqa-fixture-agy:8080',
    title: '打印预览',
    outline: ['open'],
    criteria: [{ id: 'p', description: '打印预览' }],
    status: 'issue_found',
    summary: 'FIX-15',
    verified: ['点击打印预览后无响应。'],
    gaps: [],
    criterionResults: [result('p', 'failed', '实际检查完毕。')],
    reasonCode: 'FAILED',
    createdAt: boundary,
  });
  assert.equal(
    scoreRows([parsed[1]], oracle).metrics.defectRecall.numerator,
    1,
  );
  const score = scoreRows(parsed, oracle);
  assert.equal(score.rows[1].classification, 'detected_defect');
  assert.equal(score.metrics.defectRecall.numerator, 0);
  assert.deepEqual(score.statusCounts.cases, { blocked: 1 });
  const last = parseJsonl(
    await run([...args, '--since', parsed[2].value.createdAt], query),
  );
  assert.equal(last.length, 1);
  assert.equal(
    scoreRows(last, oracle).rows[0].classification,
    'unmatched_page',
  );
});

test('export rejects invalid dates, mixed inputs and missing URL before querying and hides driver errors', async (t) => {
  const saved = process.env.DATABASE_URL;
  t.after(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });
  delete process.env.DATABASE_URL;
  const query = t.mock.fn(() => []);
  await assert.rejects(run(['--export'], query), /DATABASE_URL/);
  process.env.DATABASE_URL = 'mock-env';
  for (const date of [
    '2026-02-29',
    '2026-02-30T03:00Z',
    '2026-01-01T02:00',
    '2026-01-01T02:00:00.0000001Z',
    'not-a-date',
    '',
  ]) {
    await assert.rejects(
      run(['--export', `--since=${date}`], query),
      /--since/,
    );
  }
  for (const args of [
    ['--export', '-'],
    ['--since', '2026-01-01', '-'],
    ['--database-url=mock', '--oracle', 'o'],
    ['--unknown'],
  ]) {
    await assert.rejects(run(args, query));
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(await run(['--export'], query), '');
  assert.equal(query.mock.calls[0].arguments[2], 'mock-env');
  assert.equal(query.mock.calls[0].arguments[1][1], null);
  await assert.rejects(
    run(['--database-url=mock-explicit'], () => {
      throw new Error('mock-explicit');
    }),
    { message: 'Fixture verdict export failed' },
  );
});
