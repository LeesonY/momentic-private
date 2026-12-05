import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdownReport } from '../dist/index.js';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const report = {
  schemaVersion: 1,
  example: false,
  generatedAt: '2026-12-05T08:00:00.000Z',
  run: {
    id: uuid(1),
    projectId: uuid(2),
    title: '柔性只读冒烟',
    targetUrl: 'http://example.test/',
    status: 'completed',
    phase: 'done',
    completion: 'partial',
    terminationReason: 'model_failure',
    createdAt: '2026-12-05T07:00:00.000Z',
    effectiveConfig: { actionPolicy: 'non_submitting' },
  },
  summary: {
    planned: 1,
    passed: 0,
    issueFound: 1,
    blocked: 0,
    inconclusive: 0,
    notRun: 0,
    attempted: 1,
    evaluated: 1,
    passRate: 0,
    attemptRate: 1,
  },
  cases: [
    {
      definition: {
        id: uuid(3),
        title: '供应链预警',
        summary: '只读查看',
        outline: ['Navigate http://example.test/login', '进入供应链预警'],
      },
      outcome: 'issue_found',
      verdict: {
        id: uuid(4),
        summary: '详情缺少编号',
        gaps: ['导出未验证'],
        criterionResults: [
          {
            criterionId: 'detail',
            result: 'failed',
            reason: '编号为空',
            evidenceRefs: [],
          },
        ],
      },
    },
  ],
  findings: [
    {
      id: uuid(5),
      title: '详情缺少漏洞编号',
      status: 'confirmed',
      severity: 'medium',
      triageDisposition: 'open',
      caseIds: [uuid(3)],
      expected: '显示编号',
      expectedSource: 'inferred',
      actual: '为空',
      reproSteps: ['Navigate http://example.test/login', '点击第 2 条的详情'],
      evidenceRefs: [],
      reproductionRef: null,
    },
  ],
  reproductions: [],
  artifacts: [],
  modelUsage: [
    {
      profileId: uuid(6),
      configuredModelId: 'gpt-6.2-sol',
      reportedModelId: null,
      requests: 3,
      inputTokens: null,
      outputTokens: 10,
      usageSource: 'estimated',
    },
  ],
  session: {
    summary: '平台自动登录成功，测试未修改业务数据。',
    assumptions: ['默认只看第一页'],
    retests: [{ findingId: uuid(7), title: '旧问题', outcome: 'recurred' }],
  },
  coverageGaps: ['分页未验证'],
  cleanupStatus: 'not_required',
  warnings: ['RATE_LIMITED：模型服务商返回 HTTP 429。'],
};

test('the Markdown export is Chinese and carries the session, assumptions, retests and warnings', () => {
  const md = renderMarkdownReport(report);
  assert.match(md, /^# LocalQA 测试报告：柔性只读冒烟/);
  assert.match(md, /\| \*\*状态\*\* \| 已完成（`completed`） \|/);
  assert.match(md, /\| \*\*允许业务操作\*\* \| 否（只读） \|/);
  assert.match(md, /### 会话总结\n\n平台自动登录成功/);
  assert.match(md, /### 3\.1 【发现问题】供应链预警/);
  assert.match(md, /`detail`：\*\*未通过\*\*（编号为空）/);
  assert.match(md, /- \*\*未能确认\*\*：\n {2}- 导出未验证/);
  // The platform's internal navigate line reads as a step a person takes.
  assert.match(md, /- 打开 http:\/\/example\.test\/login/);
  assert.match(
    md,
    / {2}1\. 打开 http:\/\/example\.test\/login\n {2}2\. 点击第 2 条的详情/,
  );
  assert.doesNotMatch(md, /Navigate /);
  assert.match(md, /- \*\*严重程度\*\*：中（`medium`）/);
  assert.match(
    md,
    /### 测试假设（AI 未询问而自行采用的默认做法，请核对）\n\n- 默认只看第一页/,
  );
  assert.match(md, /- 又出现（`recurred`） 旧问题/);
  assert.match(md, /- RATE_LIMITED：模型服务商返回 HTTP 429。/);
  // A model that reported nothing is not "the same" model.
  assert.match(
    md,
    /\| `gpt-6\.2-sol` \| 未返回 \| 3 \| 未知 \| 10 \| 估算（`estimated`） \|/,
  );
  assert.doesNotMatch(md, /\bsame\b/);
});
