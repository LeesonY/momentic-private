import type { ModelProfile, ModelReasoningEffort } from '@localqa/contracts';
import {
  MODEL_DEFAULT_OUTPUT_TOKENS,
  MODEL_MIN_OUTPUT_TOKENS,
  MODEL_MAX_OUTPUT_TOKENS,
  MODEL_MIN_CONTEXT_TOKENS,
  MODEL_MAX_CONTEXT_TOKENS,
  validModelTokenBudget,
} from '@localqa/contracts';
export {
  modelContextTokenLimit,
  MODEL_REASONING_EFFORTS,
} from '@localqa/contracts';

/** Sent as OpenAI-compatible reasoning_effort; unset sends nothing. */
export const reasoningEffortLabels: Record<ModelReasoningEffort, string> = {
  none: '关闭（none）',
  minimal: '极低（minimal）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '极高（xhigh）',
  max: '最高（max）',
};

/** Mirrors the gateway default and contract bounds for a per-call output cap. */
export const DEFAULT_OUTPUT_TOKENS = MODEL_DEFAULT_OUTPUT_TOKENS;
export const MIN_OUTPUT_TOKENS = MODEL_MIN_OUTPUT_TOKENS;
export const MAX_OUTPUT_TOKENS = MODEL_MAX_OUTPUT_TOKENS;
export const OUTPUT_TOKENS_RANGE_ERROR = `单次输出上限需为 ${MIN_OUTPUT_TOKENS}–${MAX_OUTPUT_TOKENS} 的整数`;

export const parseOutputTokens = (value: string): number | null => {
  const n = Number(value.trim());
  return Number.isInteger(n) && n >= MIN_OUTPUT_TOKENS && n <= MAX_OUTPUT_TOKENS
    ? n
    : null;
};

export const parseContextTokens = (value: string): number | null => {
  if (!value.trim()) return null;
  const number = Number(value);
  return Number.isInteger(number) &&
    number >= MODEL_MIN_CONTEXT_TOKENS &&
    number <= MODEL_MAX_CONTEXT_TOKENS
    ? number
    : null;
};
export const CONTEXT_TOKENS_RANGE_ERROR = `上下文窗口需为 ${MODEL_MIN_CONTEXT_TOKENS}–${MODEL_MAX_CONTEXT_TOKENS} 的整数`;
export const validateContextBudget = (
  contextWindowTokens: number | undefined,
  maxOutputTokens: number | undefined,
) => validModelTokenBudget({ contextWindowTokens, maxOutputTokens });

export const openAIEndpointHint =
  'Chat Completions 填基础地址（如 /v1），Responses 填完整地址（如 /v1/responses）。内网模型可用 HTTP，外部服务必须使用 HTTPS。';

export const adapterLabels: Record<ModelProfile['adapter'], string> = {
  anthropic_messages: 'Anthropic Messages',
  openai_compatible: 'OpenAI 兼容（Chat Completions / Responses）',
};

export const statusMeta: Record<
  ModelProfile['status'],
  { label: string; className: string }
> = {
  untested: { label: '未探测', className: 'badge-neutral' },
  ready: { label: '可用', className: 'badge-success' },
  degraded: { label: '降级可用', className: 'badge-warning' },
  disabled: { label: '已停用', className: 'badge-danger' },
};
