import type { Finding, ProjectFindingRow } from '@localqa/contracts';

export const severityLabel: Record<Finding['severity'], string> = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
  info: '提示',
};

export const findingStatusLabel: Record<Finding['status'], string> = {
  suspected: '待复现',
  confirmed: '已确认',
  unconfirmed: '未复现',
  blocked: '复现受阻',
};

export const triageLabel: Record<Finding['triageDisposition'], string> = {
  open: '待审核',
  accepted: '已确认是问题',
  duplicate: '重复',
  works_as_intended: '符合预期',
  cannot_reproduce: '无法复现',
  closed: '已关闭',
};

export type ReviewState = ProjectFindingRow['reviewState'];

export const reviewStateLabel: Record<ReviewState, string> = {
  needs_review: '待审核',
  open: '未解决',
  fixed: '已修复',
  dismissed: '已驳回',
};

/** How a finding relates to an earlier run's problem, if it does: another
 * occurrence of a known problem, or the return of a closed one. */
export interface EarlierLink {
  kind: 'known' | 'recurrence';
  findingId: string;
  label: string;
}

export const earlierLink = (finding: Finding): EarlierLink | null => {
  if (finding.recurrenceOf)
    return {
      kind: 'recurrence',
      findingId: finding.recurrenceOf,
      label: '再次出现',
    };
  if (finding.knownFindingId)
    return {
      kind: 'known',
      findingId: finding.knownFindingId,
      label: '已知问题',
    };
  return null;
};
