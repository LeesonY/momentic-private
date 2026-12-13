/**
 * Stable reason codes for tool execution, target resolution, and policy denials.
 *
 * 包含：
 * 1. 保留在 ToolResult.reasonCode 的执行层专用原因码（供编排层自愈和诊断）
 * 2. 收敛映射至 docs/03 §7 标准词表的原因码
 */
export const STABLE_REASON_CODES = Object.freeze({
  // 执行层专用：保留在 ToolResult.reasonCode，不扩大 ActionDenial 合约
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  TARGET_AMBIGUOUS: 'TARGET_AMBIGUOUS',
  TARGET_HIDDEN: 'TARGET_HIDDEN',
  TARGET_DISABLED: 'TARGET_DISABLED',
  ACTION_TIMEOUT: 'ACTION_TIMEOUT',
  REPEATED_ACTION_LIMIT: 'REPEATED_ACTION_LIMIT',
  SELECT_TARGET_UNSUPPORTED: 'SELECT_TARGET_UNSUPPORTED',
  OPTION_NOT_FOUND: 'OPTION_NOT_FOUND',
  OPTION_AMBIGUOUS: 'OPTION_AMBIGUOUS',
  OPTION_SCAN_LIMIT: 'OPTION_SCAN_LIMIT',
  OPTION_NOT_APPLIED: 'OPTION_NOT_APPLIED',

  // 收敛映射至 docs/03 §7 标准词表的原因码
  POLICY_DENIED: 'POLICY_DENIED',
  TARGET_NOT_ALLOWED: 'TARGET_NOT_ALLOWED',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  USER_CANCELLED: 'USER_CANCELLED',
  BROWSER_UNAVAILABLE: 'BROWSER_UNAVAILABLE',
  CAPTURE_FAILED: 'CAPTURE_FAILED',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const);

export type StableReasonCode =
  (typeof STABLE_REASON_CODES)[keyof typeof STABLE_REASON_CODES];

export type ExecutionMode =
  'non_submitting' | 'approved_workflows' | 'exploration' | 'full';

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ApprovedAuthState {
  cookies?: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
  }>;
  origins?: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
    /** Optional for backward compatibility with previously captured state. */
    sessionStorage?: Array<{ name: string; value: string }>;
  }>;
}

export interface ActionReadFailure {
  method: 'GET' | 'HEAD' | 'POST';
  path: string;
  status: number | null;
}

export interface ActionReadFailureSummary {
  items: ActionReadFailure[];
  omitted: number;
}

export interface BrowserSessionOptions {
  sessionId?: string | undefined;
  projectId: string;
  runId: string;
  taskId: string;
  mode?: ExecutionMode | undefined;
  writeScope?: readonly string[] | undefined;
  /** Frozen server-approved policy. Strict by default; never a model decision. */
  tlsPolicy?: 'strict' | 'allow_self_signed' | undefined;
  viewport?: ViewportSize | undefined;
  userAgent?: string | undefined;
  locale?: string | undefined;
  timezoneId?: string | undefined;
  allowedOrigins?: string[] | undefined;
  restrictedPaths?: string[] | undefined;
  approvedAuthState?: ApprovedAuthState | undefined;
  defaultActionTimeoutMs?: number | undefined;
  navigationTimeoutMs?: number | undefined;
  enableTrace?: boolean | undefined;
  artifactsDir?: string | undefined;
  /** Capture rrweb replay and timestamped console/network evidence for this task. */
  enableRecording?: boolean | undefined;
  /** Raw rrweb event cap; tests lower it. Compressed output is capped separately. */
  maxRecordingBytes?: number | undefined;
}

/** What a browser session accumulated for a task recording. */
export interface SessionRecording {
  events: unknown[];
  consoleEntries: Array<{
    at: string;
    level: 'log' | 'info' | 'warn' | 'error';
    source: 'console' | 'pageerror';
    text: string;
  }>;
  networkEntries: Array<{
    at: string;
    method: string;
    url: string;
    resourceType: string;
    status: number | null;
    failed: boolean;
    durationMs: number | null;
    summary?: string;
  }>;
  status: 'recording' | 'available' | 'degraded';
  error: string | null;
  /** Non-fatal truncation notes; they belong in TaskRecording.error. */
  notes: string[];
  startedAt: string | null;
  endedAt: string | null;
  viewport: ViewportSize;
  /** Images, fonts and stylesheets the pages loaded, by URL and content. */
  assets?: {
    urls: Array<{ url: string; sha256: string }>;
    files: Array<{ sha256: string; mediaType: string; data: Uint8Array }>;
  };
}

export interface ActionTargetMetadata {
  nodeId?: string | undefined;
  role?: string | undefined;
  name?: string | undefined;
  text?: string | undefined;
  tag?: string | undefined;
  isDangerousMutation?: boolean | undefined;
  href?: string | undefined;
  actionUrl?: string | undefined;
}

export interface PolicyCheckResult {
  allowed: boolean;
  reasonCode?: StableReasonCode | undefined;
  reason?: string | undefined;
}

export interface TargetResolutionResult {
  status: 'resolved' | 'rejected';
  reasonCode?: StableReasonCode | undefined;
  message?: string | undefined;
  matchCount?: number | undefined;
}

export interface RecorderOptions {
  projectId: string;
  runId: string;
  taskId?: string | null | undefined;
  maxConsoleSummary?: number | undefined;
  maxNetworkSummary?: number | undefined;
  maxConsoleBuffer?: number | undefined;
  maxNetworkBuffer?: number | undefined;
  artifactsDir?: string | undefined;
}
