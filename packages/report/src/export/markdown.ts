import type {
  CaseRecord,
  Finding,
  Report,
  SessionRetest,
} from '@localqa/contracts';
import type { ManifestMap } from '../artifacts/types.js';
import {
  FROZEN_RETEST_REASON,
  projectedFrozenRetestCaseIds,
} from '../builder/report.js';

// Chinese labels for the codes a reader meets in the export. The code stays
// next to the label so a report can still be matched with logs and the API.
const LABELS = {
  runStatus: {
    queued: '排队中',
    running: '运行中',
    awaiting_input: '等待回答',
    cancelling: '取消中',
    completed: '已完成',
    cancelled: '已取消',
    failed: '失败',
  },
  outcome: {
    passed: '通过',
    issue_found: '发现问题',
    blocked: '受阻',
    inconclusive: '无结论',
    not_run: '未执行',
  },
  criterion: {
    passed: '通过',
    failed: '未通过',
    not_evaluated: '未评估',
    unknown: '未知',
  },
  findingStatus: {
    suspected: '疑似',
    confirmed: '已复现确认',
    unconfirmed: '未能复现',
    blocked: '复现受阻',
  },
  severity: {
    critical: '严重',
    high: '高',
    medium: '中',
    low: '低',
    info: '提示',
  },
  triage: {
    open: '待审核',
    accepted: '已确认',
    duplicate: '重复',
    works_as_intended: '符合预期',
    cannot_reproduce: '无法复现',
    closed: '已关闭',
  },
  source: {
    generic_smoke: '通用冒烟',
    user_spec: '用户需求',
    project_knowledge: '项目知识',
    saved_case: '已保存用例',
    inferred: '推断',
  },
  retest: {
    fixed: '已修复',
    recurred: '又出现',
    inconclusive: '无结论',
    pending: '待定',
    not_run: '未复测',
  },
  cleanup: {
    not_required: '无需清理',
    pending: '待清理',
    running: '清理中',
    succeeded: '已清理',
    failed: '清理失败',
    manual_required: '需人工清理',
  },
  usage: {
    reported: '服务商返回',
    estimated: '估算',
    mixed: '混合',
    unknown: '未知',
  },
} satisfies Record<string, Record<string, string>>;
const textOf = (kind: keyof typeof LABELS, code: string): string | undefined =>
  (LABELS[kind] as Record<string, string>)[code];

/** "已完成（`completed`）", or the bare code when it has no label. */
function label(kind: keyof typeof LABELS, code: string | null | undefined) {
  if (code === null || code === undefined || code === '') return '无';
  const text = textOf(kind, code);
  return text ? `${text}（\`${code}\`）` : `\`${code}\``;
}

/** A Finding is the stored observation, including its historical links.
 * An exact associated retest with no current conclusion cannot also supply
 * a confirmed recurrence in the current comparison. An independent,
 * conclusive retest of that same Finding still counts. */
function unconfirmedLinkedFinding(
  finding: Finding,
  retests: readonly SessionRetest[],
  casesById: ReadonlyMap<string, CaseRecord>,
): boolean {
  if (!finding.recurrenceOf && !finding.knownFindingId) return false;
  const findingId = finding.id.toLowerCase();
  const caseIds = new Set(finding.caseIds.map((id) => id.toLowerCase()));
  const related = retests.filter(
    (retest) =>
      retest.recurrenceFindingId?.toLowerCase() === findingId ||
      (retest.caseId && caseIds.has(retest.caseId.toLowerCase())),
  );
  if (related.some((r) => r.outcome === 'recurred')) return false;
  const cases = [...caseIds].map((id) => casesById.get(id));
  if (cases.some((record) => record?.outcome === 'issue_found')) return false; // an independent clear member still supports the finding
  return (
    related.some(
      (r) => r.outcome === 'inconclusive' || r.outcome === 'pending',
    ) ||
    cases.some(
      (record) =>
        record?.outcome === 'inconclusive' &&
        [
          'ACTION_WRITE_PENDING',
          'ACTION_OUTCOME_UNKNOWN',
          FROZEN_RETEST_REASON,
        ].includes(record.verdict?.reasonCode ?? ''),
    )
  );
}

export function renderMarkdownReport(
  report: Report,
  manifest?: ManifestMap,
): string {
  const lines: string[] = [];
  const isTerminal = ['completed', 'cancelled', 'failed'].includes(
    report.run.status,
  );
  const title = report.session?.title || report.run.title;
  const retests = report.session?.retests ?? [];

  lines.push(`# LocalQA 测试报告${title ? `：${title}` : ''}`);
  lines.push('');

  if (!isTerminal) {
    lines.push(`> **[快照 / 未完成时导出]**`);
    lines.push(
      `> 导出时会话仍在进行（状态 ${label('runStatus', report.run.status)}，阶段 \`${report.run.phase}\`），下面的数字和结论只代表导出那一刻，不是最终结果。`,
    );
    lines.push('');
  }

  // Section 1: Run Metadata
  lines.push(`## 1. 会话概况`);
  lines.push('');
  lines.push(`| 项目 | 内容 |`);
  lines.push(`| :--- | :--- |`);
  lines.push(`| **会话 ID** | \`${report.run.id}\` |`);
  lines.push(`| **项目 ID** | \`${report.run.projectId}\` |`);
  lines.push(`| **目标地址** | \`${report.run.targetUrl}\` |`);
  lines.push(`| **状态** | ${label('runStatus', report.run.status)} |`);
  lines.push(`| **阶段** | \`${report.run.phase}\` |`);
  lines.push(`| **完成度** | \`${report.run.completion}\` |`);
  lines.push(
    `| **结束原因** | ${report.run.terminationReason ? `\`${report.run.terminationReason}\`` : '无'} |`,
  );
  lines.push(
    `| **允许业务操作** | ${report.run.effectiveConfig.actionPolicy === 'approved_workflows' ? '是' : '否（只读）'} |`,
  );
  lines.push(`| **创建时间** | ${report.run.createdAt} |`);
  lines.push(`| **报告生成时间** | ${report.generatedAt} |`);
  lines.push('');

  if (report.session?.summary) {
    lines.push(`### 会话总结`);
    lines.push('');
    lines.push(report.session.summary);
    lines.push('');
  }

  // Section 2: Deterministic Summary
  const s = report.summary;
  lines.push(`## 2. 统计`);
  lines.push('');
  lines.push(`| 指标 | 数值 | 说明 |`);
  lines.push(`| :--- | :--- | :--- |`);
  lines.push(`| **计划用例** | ${s.planned} | 本次范围内计划的用例数 |`);
  lines.push(`| **通过** | ${s.passed} | 全部验收标准通过的用例 |`);
  lines.push(`| **发现问题** | ${s.issueFound} | 确认与验收标准不符的用例 |`);
  lines.push(
    `| **受阻** | ${s.blocked} | 因账号、权限、数据、环境等没能判定的用例 |`,
  );
  lines.push(
    `| **无结论** | ${s.inconclusive} | 结果不明确或执行被中断的用例 |`,
  );
  lines.push(`| **未执行** | ${s.notRun} | 计划了但没有开始的用例 |`);
  lines.push(`| **已执行** | ${s.attempted} | 至少执行过一次的用例 |`);
  lines.push(
    `| **已判定** | ${s.evaluated} | 有明确结论的用例（通过 + 发现问题） |`,
  );
  lines.push(
    `| **通过率** | ${s.passRate !== null ? `${(s.passRate * 100).toFixed(1)}%` : '无（已判定为 0）'} | 通过 / 已判定 |`,
  );
  lines.push(
    `| **执行率** | ${s.attemptRate !== null ? `${(s.attemptRate * 100).toFixed(1)}%` : '无（计划为 0）'} | 已执行 / 计划 |`,
  );
  lines.push('');

  // Section 3: Test Cases
  lines.push(`## 3. 测试用例（${report.cases.length} 条）`);
  lines.push('');
  let caseIndex = 1;
  for (const c of report.cases) {
    const tag = textOf('outcome', c.outcome) ?? c.outcome;
    lines.push(`### 3.${caseIndex++} 【${tag}】${c.definition.title}`);
    lines.push('');
    lines.push(`- **用例 ID**：\`${c.definition.id}\``);
    lines.push(`- **结论**：${label('outcome', c.outcome)}`);
    lines.push(`- **说明**：${c.definition.summary}`);
    if (c.definition.outline && c.definition.outline.length > 0) {
      lines.push(`- **步骤**：`);
      for (const step of c.definition.outline) {
        lines.push(
          `  - ${step.startsWith('Navigate ') ? `打开 ${step.slice(9)}` : step}`,
        );
      }
    }

    if (c.verdict) {
      const frozen = c.verdict.reasonCode === FROZEN_RETEST_REASON;
      lines.push(`- **判定 ID**：\`${c.verdict.id}\``);
      if (c.verdict.summary) {
        const held = [
          'ACTION_OUTCOME_UNKNOWN',
          'ACTION_WRITE_PENDING',
        ].includes(c.verdict.reasonCode);
        lines.push(
          `- **${frozen || held ? '当前判定' : '最近一次执行报告'}**：${c.verdict.summary}`,
        );
      }
      lines.push(`- **验收标准**：`);
      for (const cr of c.verdict.criterionResults) {
        lines.push(
          `  - \`${cr.criterionId}\`：**${textOf('criterion', cr.result) ?? cr.result}**（${cr.reason}）`,
        );
        if (cr.evidenceRefs.length > 0) {
          lines.push(frozen ? '    - 历史执行证据：' : '    - 证据：');
          for (const ref of cr.evidenceRefs) {
            const m = manifest?.get(ref);
            if (m && m.status === 'available' && m.relativePath) {
              lines.push(
                `      - [证据 ${ref}](${m.relativePath})（\`${m.kind}\`，${m.bytes} 字节）`,
              );
            } else if (m) {
              lines.push(
                `      - 证据 \`${ref}\`（${m.kind}，${m.status}：${m.error ?? '未包含'}）`,
              );
            } else {
              lines.push(`      - 证据 \`${ref}\``);
            }
          }
        }
      }
      if (c.verdict.gaps?.length) {
        lines.push(`- **未能确认**：`);
        for (const gap of c.verdict.gaps) lines.push(`  - ${gap}`);
      }
    } else {
      lines.push(`- **判定**：无（结论：${label('outcome', c.outcome)}）`);
    }
    lines.push('');
  }

  // Section 4: keep aliases and frozen-only records for traceability.
  const independent = report.findings.filter(
    (f) => f.triageDisposition !== 'duplicate',
  );
  const duplicates = report.findings.filter(
    (f) => f.triageDisposition === 'duplicate',
  );
  const casesById = new Map(
    report.cases.map((c) => [c.definition.id.toLowerCase(), c]),
  );
  const frozenCaseIds = projectedFrozenRetestCaseIds(report.cases, retests);
  const confirmedOccurrences = new Set(
    retests.flatMap((r) =>
      r.outcome === 'recurred' && r.recurrenceFindingId
        ? [r.recurrenceFindingId.toLowerCase()]
        : [],
    ),
  );
  const historicalOnly = independent.filter((f) => {
    if (
      f.duplicateOf ||
      f.knownFindingId ||
      f.recurrenceOf ||
      confirmedOccurrences.has(f.id.toLowerCase())
    )
      return false;
    const caseIds = f.caseIds.map((id) => id.toLowerCase());
    return (
      caseIds.some((id) => frozenCaseIds.has(id)) &&
      !caseIds.some((id) => casesById.get(id)?.outcome === 'issue_found')
    );
  });
  const historicalIds = new Set(historicalOnly.map((f) => f.id));
  const findings = independent.filter((f) => !historicalIds.has(f.id));
  const unconfirmedLinks = new Set(
    findings
      .filter((f) => unconfirmedLinkedFinding(f, retests, casesById))
      .map((f) => f.id),
  );
  lines.push(`## 4. 发现的问题与复现（${findings.length} 个独立问题）`);
  lines.push('');
  if (findings.length === 0) {
    lines.push(`本次没有记录独立的问题。`);
  } else {
    let findingIndex = 1;
    for (const f of findings) {
      const historicalLink = unconfirmedLinks.has(f.id);
      lines.push(`### 4.${findingIndex++} 问题：${f.title}`);
      lines.push('');
      lines.push(`- **问题 ID**：\`${f.id}\``);
      lines.push(
        `- **状态${historicalLink ? '（历史记录）' : ''}**：${label('findingStatus', f.status)}`,
      );
      lines.push(`- **严重程度**：${label('severity', f.severity)}`);
      lines.push(`- **审核**：${label('triage', f.triageDisposition)}`);
      if (f.knownFindingId)
        lines.push(
          historicalLink
            ? `- **历史已知问题关联**：\`${f.knownFindingId}\`（关联复测未确认）`
            : `- **已知问题**：与之前会话的 \`${f.knownFindingId}\` 是同一个问题`,
        );
      if (f.recurrenceOf)
        lines.push(
          historicalLink
            ? `- **历史再次出现关联**：\`${f.recurrenceOf}\`（关联复测未确认）`
            : `- **又出现**：与 \`${f.recurrenceOf}\` 是同一个问题，它之前已关闭、在禅道里已解决或无法复现`,
        );
      if (f.externalIssue)
        lines.push(
          `- **禅道**：[Bug #${f.externalIssue.id}](${f.externalIssue.url})（${f.externalIssue.status ?? '状态未知'}）`,
        );
      lines.push(
        `- **相关用例**：${f.caseIds.map((id) => `\`${id}\``).join('、')}`,
      );
      lines.push(
        `- **期望结果**：${f.expected}（依据：${label('source', f.expectedSource)}）`,
      );
      lines.push(`- **实际结果**：${f.actual}`);
      if (f.reproSteps.length > 0) {
        lines.push(`- **复现步骤**：`);
        f.reproSteps.forEach((step, index) =>
          lines.push(
            `  ${index + 1}. ${step.startsWith('Navigate ') ? `打开 ${step.slice(9)}` : step}`,
          ),
        );
      }
      if (f.reproductionRef) {
        lines.push(`- **复现记录**：\`${f.reproductionRef}\``);
      }
      if (f.evidenceRefs.length > 0) {
        lines.push(`- **证据**：`);
        for (const ref of f.evidenceRefs) {
          const m = manifest?.get(ref);
          if (m && m.status === 'available' && m.relativePath) {
            lines.push(`  - [证据 ${ref}](${m.relativePath})（\`${m.kind}\`）`);
          } else if (m) {
            lines.push(
              `  - 证据 \`${ref}\`（${m.status}：${m.error ?? '未包含'}）`,
            );
          } else {
            lines.push(`  - 证据 \`${ref}\``);
          }
        }
      }
      lines.push('');
    }
  }
  if (historicalOnly.length) {
    lines.push(`### 仅供历史查阅的问题（不计数）`, '');
    for (const finding of historicalOnly)
      lines.push(
        `- 问题 \`${finding.id}\`：关联复测未确认，原记录与证据见 JSON 报告。`,
      );
    lines.push('');
  }
  if (duplicates.length) {
    lines.push(`### 已合并的重复问题（不计数）`);
    lines.push('');
    for (const duplicate of duplicates)
      lines.push(
        `- 重复 \`${duplicate.id}\`（${duplicate.title}）→ ${duplicate.duplicateOf ? `\`${duplicate.duplicateOf}\`` : '未指定保留的问题'}`,
      );
    lines.push('');
  }
  lines.push('');

  // Section 5: Model Usage
  lines.push(`## 5. 模型用量`);
  lines.push('');
  if (report.modelUsage.length === 0) {
    lines.push(`没有记录到模型调用。`);
  } else {
    lines.push(
      `| 模型配置 ID | 配置的模型 | 服务商返回的模型 | 请求数 | 输入 tokens | 输出 tokens | 用量来源 |`,
    );
    lines.push(`| :--- | :--- | :--- | :--- | :--- | :--- | :--- |`);
    for (const u of report.modelUsage) {
      lines.push(
        `| \`${u.profileId}\` | \`${u.configuredModelId}\` | ${u.reportedModelId ? `\`${u.reportedModelId}\`` : '未返回'} | ${u.requests} | ${u.inputTokens ?? '未知'} | ${u.outputTokens ?? '未知'} | ${label('usage', u.usageSource)} |`,
      );
    }
  }
  lines.push('');

  // Section 6: Coverage Gaps
  lines.push(`## 6. 覆盖缺口`);
  lines.push('');
  if (report.coverageGaps.length === 0) lines.push(`没有记录覆盖缺口。`);
  for (const gap of report.coverageGaps) {
    lines.push(`- ${gap}`);
  }
  lines.push('');
  const assumptions = report.session?.assumptions ?? [];
  if (assumptions.length) {
    lines.push(`### 测试假设（AI 未询问而自行采用的默认做法，请核对）`);
    lines.push('');
    for (const item of assumptions) lines.push(`- ${item}`);
    lines.push('');
  }
  // Compared with earlier runs: what is new, what came back, what is fixed.
  const unique = independent.filter((f) => !f.duplicateOf);
  const current = findings.filter(
    (f) => !f.duplicateOf && !unconfirmedLinks.has(f.id),
  );
  if (
    retests.length ||
    unique.some((f) => f.knownFindingId || f.recurrenceOf)
  ) {
    const outcome = (name: string) =>
      retests.filter((r) => r.outcome === name).length;
    lines.push(`### 与之前版本对比`);
    lines.push('');
    lines.push(
      `- 新问题：${current.filter((f) => !f.knownFindingId && !f.recurrenceOf).length}`,
    );
    lines.push(
      `- 再次出现的已知问题：${current.filter((f) => f.knownFindingId && !f.recurrenceOf).length}`,
    );
    lines.push(
      `- 已修复又出现：${current.filter((f) => f.recurrenceOf).length}`,
    );
    const historicalLinks = unique.filter((f) =>
      unconfirmedLinks.has(f.id),
    ).length;
    if (historicalLinks)
      lines.push(`- 仅有历史问题关联、复测未确认：${historicalLinks}`);
    lines.push(`- 复测确认已修复：${outcome('fixed')}`);
    if (outcome('inconclusive') + outcome('pending'))
      lines.push(
        `- 复测没有结论：${outcome('inconclusive') + outcome('pending')}`,
      );
    if (outcome('not_run')) lines.push(`- 未执行复测：${outcome('not_run')}`);
    lines.push('');
    for (const retest of retests)
      lines.push(
        `- ${label('retest', retest.outcome)} ${retest.title}（\`${retest.findingId}\`）`,
      );
    if (retests.length) lines.push('');
  }

  // Section 7: Warnings & Environment Notes
  lines.push(`## 7. 警告与环境说明`);
  lines.push('');
  lines.push(`- **测试数据清理**：${label('cleanup', report.cleanupStatus)}`);
  if (report.warnings.length === 0) {
    lines.push(`- 没有警告。`);
  } else {
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}
