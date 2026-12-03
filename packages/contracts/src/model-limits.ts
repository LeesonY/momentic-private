/** Shared defaults for stored model profiles, forms and the model gateway. */
export const MODEL_DEFAULT_INPUT_TOKENS = 12_000;
export const MODEL_DEFAULT_OUTPUT_TOKENS = 4_000;
export const MODEL_MIN_OUTPUT_TOKENS = 256;
/** GPT-6.2 Sol/Astra document 128,000 max output tokens. */
export const MODEL_MAX_OUTPUT_TOKENS = 128_000;
export const MODEL_MIN_CONTEXT_TOKENS = 1_024;
export const MODEL_MAX_CONTEXT_TOKENS = 2_000_000;
/**
 * OpenAI-compatible reasoning_effort values, weakest first. A profile without
 * one sends no reasoning_effort, so the provider default applies.
 */
export const MODEL_REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ModelReasoningEffort = (typeof MODEL_REASONING_EFFORTS)[number];

export interface ModelTokenConfig {
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}

export function modelOutputTokenLimit(profile?: ModelTokenConfig): number {
  const configured = profile?.maxOutputTokens;
  return typeof configured === 'number' &&
    Number.isSafeInteger(configured) &&
    configured >= MODEL_MIN_OUTPUT_TOKENS &&
    configured <= MODEL_MAX_OUTPUT_TOKENS
    ? configured
    : MODEL_DEFAULT_OUTPUT_TOKENS;
}

export function modelContextTokenLimit(profile?: ModelTokenConfig): number {
  return (
    profile?.contextWindowTokens ??
    MODEL_DEFAULT_INPUT_TOKENS + modelOutputTokenLimit(profile)
  );
}

export function validModelTokenBudget(profile: ModelTokenConfig): boolean {
  const window = profile.contextWindowTokens;
  return (
    window === undefined ||
    (Number.isSafeInteger(window) &&
      window >= MODEL_MIN_CONTEXT_TOKENS &&
      window <= MODEL_MAX_CONTEXT_TOKENS &&
      window > modelOutputTokenLimit(profile))
  );
}
