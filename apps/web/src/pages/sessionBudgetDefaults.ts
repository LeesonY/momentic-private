/**
 * Editable session budget defaults for the new-session composer.
 *
 * Mirrors the server's SESSION_DEFAULT_LIMITS (packages/domain/src/index.ts),
 * sized for a 100+ case release: 150 cases, 50 pages, 8h, 6000 actions,
 * 30 actions per case, 8 agents (plus 10000 model calls, 100M tokens and 60
 * reproductions that only the server sets).
 * The web app cannot import @localqa/domain (it is server-side and not a web
 * dependency), so the values are copied here; keep them in sync with the source
 * — `sessionBudget.test.mjs` asserts the numbers the composer shows.
 *
 * Only user-editable fields are listed. Non-editable limits
 * (maxModelCalls, maxReproductions, maxTotalTokens) are never sent from the
 * client so the server default always applies.
 */
export const SESSION_BUDGET_DEFAULTS = {
  maxCases: 150,
  maxPages: 50,
  maxDepth: 2,
  maxActiveSeconds: 28800,
  maxActions: 6000,
  maxActionsPerCase: 30,
  concurrency: 8,
};
