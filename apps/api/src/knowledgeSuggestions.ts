import type { Finding, KnowledgeOrigin } from '@localqa/contracts';

export const KNOWLEDGE_TITLE_MAX_LENGTH = 200;
export const KNOWLEDGE_TEXT_MAX_LENGTH = 20000;

export interface TriageKnowledgeDraftInput {
  finding: {
    id: string;
    runId?: string | null | undefined;
    title?: string | null | undefined;
    actual?: string | null | undefined;
    expected?: string | null | undefined;
  };
  disposition: Finding['triageDisposition'];
  reason?: string | null | undefined;
  runId?: string | null | undefined;
}

export interface TriageKnowledgeDraft {
  kind: 'rule';
  approved: false;
  title: string;
  text: string;
  origin: {
    kind: 'triage';
    findingId: string;
    runId: string | null;
  };
}

export function truncateKnowledgeString(
  value: string,
  maxLength: number,
): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const sliced = value.slice(0, maxLength);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
}

function formatTriageField(value: string | null | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : '（无）';
}

export function buildTriageKnowledgeDraft(
  input: TriageKnowledgeDraftInput,
): TriageKnowledgeDraft | null {
  if (input.disposition !== 'works_as_intended') {
    return null;
  }

  const rawTitle = `符合预期：${input.finding.title ?? ''}`;
  const rawText = [
    '以下行为经人工审核确认为产品设计如此，不是缺陷，测试时不要再作为问题报告：',
    `实际表现：${formatTriageField(input.finding.actual)}`,
    `原以为的期望：${formatTriageField(input.finding.expected)}`,
    `审核理由：${formatTriageField(input.reason)}`,
  ].join('\n');

  const resolvedRunId =
    input.runId === undefined ? input.finding.runId : input.runId;

  return {
    kind: 'rule',
    approved: false,
    title: truncateKnowledgeString(rawTitle, KNOWLEDGE_TITLE_MAX_LENGTH),
    text: truncateKnowledgeString(rawText, KNOWLEDGE_TEXT_MAX_LENGTH),
    origin: {
      kind: 'triage',
      findingId: input.finding.id,
      runId: resolvedRunId ?? null,
    },
  };
}

export function hasKnowledgeForFinding(
  items: Iterable<
    { origin?: KnowledgeOrigin | null | undefined } | null | undefined
  >,
  findingId: string,
): boolean {
  if (!findingId) return false;
  for (const item of items) {
    if (item?.origin?.findingId === findingId) {
      return true;
    }
  }
  return false;
}
