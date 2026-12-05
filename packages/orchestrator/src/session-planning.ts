import {
  parseContract,
  type CandidateCase,
  type Criterion,
  type SessionDecision,
} from '@localqa/contracts';
import { displayUrl, validateTarget, DomainError } from '@localqa/domain';
import { hashPayload } from '@localqa/storage';
import type { RetestTarget } from './session-retests.js';

export type SessionSource = {
  kind: Criterion['sourceKind'];
  ref: string;
  text: string;
};
export type PlannedSessionCase = CandidateCase & {
  entryUrl: string;
  /** The earlier finding (marked fixed) this case re-checks. */
  retestOf?: string;
};
export interface PlanningContext {
  targetUrl: string;
  allowedOrigins: readonly string[];
  protectedOrigins: readonly string[];
  remainingCases: number;
  remainingPages: number;
  sources: readonly SessionSource[];
  existingCases: readonly (CandidateCase & { entryUrl?: string })[];
  exploredUrls: readonly string[];
  /** Signed-out exploration is a separate observation state. */
  signedOutExploredUrls?: readonly string[];
  /** URLs present in the projected plan context when the response is reviewed. */
  attachedObservationUrls?: readonly string[];
  /** Running/queued explores reserve budget but are not yet explored. */
  pendingExploreTargets?: readonly { url: string; signedOut: boolean }[];
  imageInput?: boolean;
  /** Earlier problems marked fixed that a case may re-check (retestOf). */
  retestFindings?: readonly RetestTarget[];
  /** Earlier findings this session already has a retest case for. */
  claimedRetests?: readonly string[];
}
const normalize = (text: string) =>
  text.trim().replace(/\s+/g, ' ').toLowerCase();
export function sessionEntryUrl(
  c: CandidateCase & { entryUrl?: string },
  fallback: string,
): string {
  const navigation = c.outline[0]?.startsWith('Navigate ')
    ? c.outline[0].slice(9)
    : undefined;
  return displayUrl(c.entryUrl ?? navigation ?? fallback);
}
function entryTitleKey(
  c: CandidateCase & { entryUrl?: string },
  fallback: string,
): string {
  return hashPayload({
    entry: sessionEntryUrl(c, fallback),
    requiresLogin: c.requiresLogin !== false,
    title: c.title.replace(/[\s\p{P}]/gu, '').toLowerCase(),
  });
}
export function sessionCaseFingerprint(
  c: CandidateCase & { entryUrl?: string },
  fallback: string,
): string {
  const navigation = c.outline[0]?.startsWith('Navigate ')
    ? c.outline[0].slice(9)
    : null;
  return hashPayload({
    entry: sessionEntryUrl(c, fallback),
    requiresLogin: c.requiresLogin !== false,
    preconditions: c.preconditions.map(normalize),
    outline: (navigation ? c.outline.slice(1) : c.outline).map(normalize),
    criteria: c.criteria.map(({ id: _id, ...criterion }) => ({
      ...criterion,
      description: normalize(criterion.description),
    })),
  });
}
export interface AcceptedSessionDecision {
  action: SessionDecision['action'];
  rationale: string;
  cases: PlannedSessionCase[];
  /** Explored signed in (the default). */
  exploreTargets: string[];
  /** Explored without signing in, because the planner asked for that page. */
  signedOutExploreTargets: string[];
  /** The planner's own gaps followed by the platform's review notes. */
  coverageGaps: string[];
  /** The planner's own gaps only: its current view, replaced every round. */
  plannerGaps?: string[];
  /** What the review dropped or ignored, and why: kept for the report. */
  platformNotes?: string[];
  duplicateFindings?: NonNullable<SessionDecision['duplicateFindings']>;
  retryCaseIds?: string[];
  title?: string;
  /** Sensible defaults the planner chose instead of asking. */
  assumptions?: string[];
}
/** Invalid review/retry entries are recorded independently of the rest of the plan. */
export function parseSessionDecision(input: unknown): {
  decision: SessionDecision;
  notes: string[];
} {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { decision: parseContract('SessionDecision', input), notes: [] };
  const {
    duplicateFindings,
    retryCaseIds,
    signedOutExploreTargets,
    assumptions,
    ...base
  } = input as Record<string, unknown>;
  const notes: string[] = [];
  // An over-long or malformed assumption is clipped or dropped with a note; it
  // never invalidates the plan it explains.
  const assumed: string[] = [];
  if (assumptions !== undefined) {
    if (Array.isArray(assumptions)) {
      if (assumptions.length > 5)
        notes.push('assumptions 超过 5 条，超出的条目已忽略。');
      for (const item of assumptions.slice(0, 5))
        if (typeof item === 'string' && item.trim())
          assumed.push(item.trim().slice(0, 300));
    } else {
      notes.push('assumptions 格式无效，已忽略。');
    }
  }
  const entries = (value: unknown, field: string): unknown[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      notes.push(`${field} 格式无效，已忽略。`);
      return [];
    }
    if (value.length > 30)
      notes.push(`${field} 超过 30 条，超出的条目已忽略。`);
    return value.slice(0, 30);
  };
  const duplicates: NonNullable<SessionDecision['duplicateFindings']> = [];
  for (const [index, item] of entries(
    duplicateFindings,
    'duplicateFindings',
  ).entries()) {
    try {
      const entry = parseContract('SessionDuplicateFinding', item);
      if (!entry.reason.trim()) throw new DomainError('VALIDATION_ERROR');
      duplicates.push({
        ...entry,
        findingId: entry.findingId.toLowerCase(),
        sameAs: entry.sameAs.toLowerCase(),
      });
    } catch {
      notes.push(`缺陷合并第 ${index + 1} 条格式无效，已忽略。`);
    }
  }
  const retries: string[] = [];
  for (const [index, item] of entries(retryCaseIds, 'retryCaseIds').entries()) {
    if (
      typeof item === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        item,
      )
    )
      retries.push(item.toLowerCase());
    else notes.push(`用例重跑第 ${index + 1} 条标识无效，已忽略。`);
  }
  // A signed-out target list that is not a plain string array is dropped with a
  // note instead of invalidating the whole round; its URLs are checked against
  // the allowed origins later, like exploreTargets.
  const signedOut: string[] = [];
  if (signedOutExploreTargets !== undefined) {
    if (Array.isArray(signedOutExploreTargets)) {
      if (signedOutExploreTargets.length > 2)
        notes.push('signedOutExploreTargets 超过 2 条，超出的条目已忽略。');
      for (const [index, item] of signedOutExploreTargets
        .slice(0, 2)
        .entries()) {
        if (typeof item === 'string' && item.trim())
          signedOut.push(item.trim());
        else
          notes.push(
            `signedOutExploreTargets 第 ${index + 1} 条不是有效地址，已忽略。`,
          );
      }
    } else {
      notes.push('signedOutExploreTargets 格式无效，已忽略。');
    }
  }
  return {
    decision: parseContract('SessionDecision', {
      ...base,
      ...(signedOut.length ? { signedOutExploreTargets: signedOut } : {}),
      ...(assumed.length ? { assumptions: assumed } : {}),
      duplicateFindings: duplicates,
      retryCaseIds: retries,
    }),
    notes,
  };
}
/** The model may reference old IDs, but only the server validates and applies changes. */
export function reviewSessionProposal(
  input: unknown,
  context: PlanningContext,
): AcceptedSessionDecision {
  const { decision: proposal, notes } = parseSessionDecision(input);
  if (
    proposal.action !== 'dispatch' &&
    (proposal.cases.length ||
      proposal.exploreTargets.length ||
      (proposal.signedOutExploreTargets?.length ?? 0) > 0)
  )
    throw new DomainError('VALIDATION_ERROR');
  if (proposal.action === 'ask' && !proposal.question?.trim())
    throw new DomainError('VALIDATION_ERROR');
  const coverageGaps = [...notes];
  if (proposal.action !== 'dispatch' && proposal.retryCaseIds?.length)
    coverageGaps.push('用例重跑只允许 action=dispatch，已忽略本次重跑请求。');
  const seen = new Set(
    context.existingCases.map((c) =>
      sessionCaseFingerprint(c, context.targetUrl),
    ),
  );
  const seenTitles = new Set(
    context.existingCases.map((c) => entryTitleKey(c, context.targetUrl)),
  );
  const cases: PlannedSessionCase[] = [];
  const claimed = new Set(context.claimedRetests ?? []);
  for (const candidate of proposal.cases) {
    const entryUrl = displayUrl(
      validateTarget(
        candidate.entryUrl,
        context.allowedOrigins,
        context.protectedOrigins,
      ).toString(),
    );
    const ids = new Set<string>();
    // Acceptance criteria are the session agent's to write, as in Mo. A
    // citation that does not check out marks the criterion as inferred
    // instead of rejecting the plan; the executing agent judges each one.
    const criteria = candidate.criteria.map((item, index): Criterion => {
      const { sourceQuote, locator, expectedValue, ...base } = item;
      const id = ids.has(item.id)
        ? `${item.id.slice(0, 58)}_${index + 1}`
        : item.id;
      ids.add(id);
      const source = context.sources.find(
        (s) => s.ref === item.sourceRef && s.kind === item.sourceKind,
      );
      const cited =
        !!source &&
        item.sourceKind !== 'saved_case' &&
        item.sourceKind !== 'generic_smoke' &&
        (item.sourceKind === 'inferred' ||
          (!!sourceQuote.trim() && source.text.includes(sourceQuote)));
      const usable = (() => {
        try {
          return parseContract('Criterion', {
            ...base,
            id,
            ...(locator
              ? {
                  locator: {
                    by: locator.by,
                    value: locator.value,
                    ...(locator.name !== null ? { name: locator.name } : {}),
                  },
                }
              : {}),
            ...(expectedValue !== null ? { expectedValue } : {}),
            ...(cited
              ? {}
              : { sourceKind: 'inferred', sourceRef: 'session:planner' }),
          });
        } catch {
          return null;
        }
      })();
      // A structured check the planner left incomplete stays a plain
      // observable expectation for the agent to judge.
      return (
        usable ??
        parseContract('Criterion', {
          id,
          kind: 'semantic',
          description: base.description,
          sourceKind: cited ? base.sourceKind : 'inferred',
          sourceRef: cited ? base.sourceRef : 'session:planner',
        })
      );
    });
    const c = {
      ...parseContract('CandidateCase', {
        title: candidate.title,
        summary: candidate.summary,
        preconditions: candidate.preconditions,
        outline: candidate.outline,
        criteria,
        ...(candidate.requiresLogin !== undefined
          ? { requiresLogin: candidate.requiresLogin }
          : {}),
      }),
      entryUrl,
    };
    const fingerprint = sessionCaseFingerprint(c, context.targetUrl);
    const titleKey = entryTitleKey(c, context.targetUrl);
    if (seen.has(fingerprint) || seenTitles.has(titleKey)) {
      coverageGaps.push(
        `重复用例已跳过（${seen.has(fingerprint) ? '精确指纹' : '同一入口及规范化标题'}）：${candidate.title}`,
      );
      continue;
    }
    if (cases.length >= context.remainingCases) {
      coverageGaps.push(`用例预算不足，未执行：${candidate.title}`);
      continue;
    }
    seen.add(fingerprint);
    seenTitles.add(titleKey);
    // A retest link is kept only for a problem offered for re-checking and
    // not already re-checked; the case itself runs either way.
    const retestOf = candidate.retestOf?.toLowerCase();
    const target = retestOf
      ? context.retestFindings?.find((t) => t.finding.id === retestOf)
      : undefined;
    if (retestOf && !target)
      coverageGaps.push(
        `复测关联已忽略（${retestOf}）：不是待复测的已修复问题。`,
      );
    else if (retestOf && claimed.has(retestOf))
      coverageGaps.push(
        `复测关联已忽略：「${target!.finding.title.slice(0, 80)}」已经有复测用例。`,
      );
    if (retestOf && target && !claimed.has(retestOf)) {
      claimed.add(retestOf);
      cases.push({ ...c, retestOf });
    } else cases.push(c);
  }
  const explored = new Set(context.exploredUrls.map(displayUrl));
  const signedOutExplored = new Set(
    (context.signedOutExploredUrls ?? []).map(displayUrl),
  );
  const attachedObservations = new Set(
    (context.attachedObservationUrls ?? []).map(displayUrl),
  );
  const pendingSignedIn = new Set(
    (context.pendingExploreTargets ?? [])
      .filter((target) => !target.signedOut)
      .map((target) => displayUrl(target.url)),
  );
  const pendingSignedOut = new Set(
    (context.pendingExploreTargets ?? [])
      .filter((target) => target.signedOut)
      .map((target) => displayUrl(target.url)),
  );
  const noteUrl = (url: string) =>
    url.length > 300 ? `${url.slice(0, 300)}…` : url;
  const exploreTargets: string[] = [];
  for (const target of proposal.exploreTargets) {
    const url = displayUrl(
      validateTarget(
        target,
        context.allowedOrigins,
        context.protectedOrigins,
      ).toString(),
    );
    if (exploreTargets.includes(url)) {
      coverageGaps.push(`本轮重复提出探索，已合并：${noteUrl(url)}`);
      continue;
    }
    if (pendingSignedIn.has(url)) {
      coverageGaps.push(
        `探索任务仍在进行，尚未取得有效观察，本轮不重复派发：${noteUrl(url)}`,
      );
      continue;
    }
    if (explored.has(url)) {
      coverageGaps.push(
        attachedObservations.has(url)
          ? `之前已探索：${noteUrl(url)}（当前规划上下文投影含同地址观察；仍以本轮模型实际输入和登录态为准）`
          : `之前探索过，但本轮规划上下文投影未附观察：${noteUrl(url)}（不能据历史判定；已跳过重复派发，需注明覆盖缺口）`,
      );
      continue;
    }
    if (exploreTargets.length >= context.remainingPages) {
      coverageGaps.push(`页面预算不足，未探索：${url}`);
      continue;
    }
    exploreTargets.push(url);
  }
  // A page explored without signing in is a different observation, so it is
  // deduped against its own list — asking for /login signed in afterwards is
  // still allowed (and vice versa), and so is asking for both in one round:
  // signed in, /login usually redirects into the app, so only the signed-out
  // run sees the login form itself. The two jobs have different keys.
  const signedOutExploreTargets: string[] = [];
  for (const target of proposal.signedOutExploreTargets ?? []) {
    const url = displayUrl(
      validateTarget(
        target,
        context.allowedOrigins,
        context.protectedOrigins,
      ).toString(),
    );
    if (signedOutExploreTargets.includes(url)) {
      coverageGaps.push(`本轮重复提出未登录探索，已合并：${noteUrl(url)}`);
      continue;
    }
    if (pendingSignedOut.has(url)) {
      coverageGaps.push(
        `未登录探索任务仍在进行，尚未取得有效观察，本轮不重复派发：${noteUrl(url)}`,
      );
      continue;
    }
    if (signedOutExplored.has(url)) {
      coverageGaps.push(
        attachedObservations.has(url)
          ? `之前未登录探索过：${noteUrl(url)}（当前规划上下文投影含同地址观察；仍需核对登录态和页面内容）`
          : `之前未登录探索过，但本轮规划上下文投影未附观察：${noteUrl(url)}（不能据历史判定；已跳过重复派发，需注明覆盖缺口）`,
      );
      continue;
    }
    if (
      exploreTargets.length + signedOutExploreTargets.length >=
      context.remainingPages
    ) {
      coverageGaps.push(`页面预算不足，未探索：${url}`);
      continue;
    }
    signedOutExploreTargets.push(url);
  }
  return {
    action: proposal.action,
    rationale: proposal.rationale,
    cases,
    exploreTargets,
    signedOutExploreTargets,
    coverageGaps: [
      ...new Set([...proposal.coverageGaps, ...coverageGaps]),
    ].slice(0, 100),
    plannerGaps: [...new Set(proposal.coverageGaps)].slice(0, 100),
    platformNotes: [...new Set(coverageGaps)].slice(0, 100),
    duplicateFindings: proposal.duplicateFindings ?? [],
    assumptions: proposal.assumptions ?? [],
    retryCaseIds:
      proposal.action === 'dispatch' ? (proposal.retryCaseIds ?? []) : [],
    ...(typeof proposal.title === 'string' && proposal.title.trim()
      ? { title: proposal.title.trim() }
      : {}),
  };
}
