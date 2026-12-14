import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ERROR_CODES } from '@localqa/contracts';
import type {
  AuthProfile,
  AuthVariable,
  BrowserSnapshot,
  CredentialMaterial,
  Criterion,
  CriterionResult,
  JsonValue,
  Locator,
  NodeTarget,
} from '@localqa/contracts';
import { STABLE_REASON_CODES } from '@localqa/browser';
import { hasPartialProviderOutput } from '@localqa/model-gateway';
import { AUTH_PROFILE_BREAKER_MESSAGE } from '@localqa/orchestrator';
import type {
  ApprovedAuthState,
  AuthEffect,
  AuthExportGrant,
  AuthPermit,
  AuthSessionBinding,
  PrivateAuthPort,
} from '@localqa/browser';

/**
 * The four private auth actions. The model never calls them: in agent mode it
 * only proposes a variable name and a node of the registered observation, and
 * this flow turns that proposal into a server-granted action.
 */
export type AuthActionName =
  'navigate_auth' | 'fill_credential' | 'submit_auth' | 'import_storage_state';
export type AuthActionSlot =
  | 'login_url'
  | 'username'
  | 'password'
  | 'otp'
  | 'variable'
  | 'submit'
  | 'storage_state';

/** Same shape as the AUTH-5 private request: no URL, secret, state, or code. */
export interface AuthActionRequest {
  requestId: string;
  sessionId: string;
  action: AuthActionName;
  slot: AuthActionSlot;
  target?: NodeTarget;
}

export interface AuthRecordOutcome {
  status: 'succeeded' | 'failed' | 'unknown' | 'cancelled';
  reasonCode: string;
}

/** One-shot private OTP handle. Real ciphertext tickets stay server-side. */
export interface AuthOtpMaterial {
  code: string;
}

/** Private capture handle issued by the trusted Runtime, opaque here. */
export interface AuthCaptureReceipt {
  stateRef: string;
}

/**
 * Trusted Worker-facing Runtime. Every method is a private service boundary:
 * the adapter never defaults to allowed and the model never sees these calls.
 * Production wiring supplies server-owned permits, OTP tickets and capture
 * gates; pure flow tests inject an explicitly labeled Fake Runtime.
 */
export interface AuthFlowRuntime {
  /** Local-memory credential material for this proof/profile. */
  material(): Promise<CredentialMaterial>;
  /**
   * Server-derived permit; the port gate calls beginAuthExecution. The permit
   * carries the full AUTH-5 binding tuple (context/profile/version/epoch/
   * purpose) and this adapter never fabricates or downgrades those fields.
   */
  grantAuth(request: AuthActionRequest): Promise<AuthPermit>;
  /**
   * Private ledger write for one action. The real adapter attaches the begin
   * receipt from the gate and forwards to the auth service method; it must not
   * fall back to the ordinary recordAction/HTTP result channel, which rejects
   * auth intents.
   */
  recordAuth(permit: AuthPermit, outcome: AuthRecordOutcome): Promise<void>;
  /** Registers the redacted observation that gives the next permit provenance. */
  recordAuthObservation(snapshot: BrowserSnapshot): Promise<void>;
  /** Exactly one private OTP wait that keeps the current lease/context. */
  pauseForOtp(): Promise<AuthOtpMaterial>;
  recordAuthCriterion(
    snapshot: BrowserSnapshot,
    result: CriterionResult,
  ): Promise<void>;
  issueCaptureGrant(): Promise<AuthExportGrant>;
  captureAuthState(
    grant: AuthExportGrant,
    state: ApprovedAuthState,
  ): Promise<AuthCaptureReceipt>;
  /** Atomically publishes shared state and ends the child initializer signed_in. */
  captureAndFinishSharedState?(
    grant: AuthExportGrant,
    state: ApprovedAuthState,
  ): Promise<AuthCaptureReceipt>;
  finishAuth(stateRef: string): Promise<void>;
  /** End a verified task-local sign-in without exporting browser state. */
  finishSignIn?(): Promise<void>;
}

/**
 * Fresh-observation handshake: a trusted adapter resolves the locator against
 * the snapshot it actually observed and returns both, so the flow can redact and
 * register that real snapshot before granting a permit for it.
 */
export interface AuthFreshObservation {
  snapshot: BrowserSnapshot;
  target: NodeTarget;
}

/**
 * Trusted adapters return targets bound to observations. AI identification
 * calls the server's frozen model; action permits remain in the private flow.
 */
export interface AuthFlowAdapters {
  identify?(
    snapshot: BrowserSnapshot,
    slot: 'username' | 'password' | 'submit' | 'otp',
    signal: AbortSignal,
  ): Promise<AuthFreshObservation | null>;
  evaluateAiSuccess?(
    snapshot: BrowserSnapshot,
    signal: AbortSignal,
  ): Promise<{ snapshot: BrowserSnapshot; result: CriterionResult }>;
  locate(
    snapshot: BrowserSnapshot,
    locator: Locator,
    signal: AbortSignal,
  ): Promise<NodeTarget | null>;
  /**
   * Preferred when present: resolves against a fresh observation and hands that
   * observation back instead of rewriting its identity onto an older snapshot.
   */
  locateFresh?(
    snapshot: BrowserSnapshot,
    locator: Locator,
    signal: AbortSignal,
  ): Promise<AuthFreshObservation | null>;
  evaluate(
    snapshot: BrowserSnapshot,
    criterion: Criterion,
    signal: AbortSignal,
  ): Promise<CriterionResult>;
  /** Fresh read-only observation of the current page (agent mode). */
  observe?(signal: AbortSignal): Promise<BrowserSnapshot>;
  /** Optional browser-backed check performed *before* requesting a mutating
   * grant. A stale target is never granted or executed, so it can safely be
   * re-observed without replaying an unknown credential/submit outcome. */
  preflightTarget?(target: NodeTarget, signal: AbortSignal): Promise<boolean>;
}

/** What the agent driver may see: variable names and notes, never values. */
export interface AgentLoginStepInput {
  instructions: string;
  variables: readonly AuthVariable[];
  /** The redacted observation registered for this session. */
  snapshot: BrowserSnapshot;
  history: readonly AgentLoginHistoryEntry[];
  /** Constant code for why the previous proposal was not executed. */
  issue: string | null;
  /**
   * Page texts that appeared while a confirmed submit was settling and were
   * gone again from the final observation (a failed-login notice, for example).
   * Already redacted by the private port, bounded, and never a credential
   * value; they let the agent name the real reason it is blocked instead of
   * only reporting that the sign-in form is still there.
   */
  notices?: readonly string[] | undefined;
}

export interface AgentLoginHistoryEntry {
  action: 'fill' | 'click' | 'otp' | 'wait';
  variable?: string;
  nodeId?: string;
  label?: string;
}

/** One proposal. Every target must belong to the given snapshot. */
export type AgentLoginDecision =
  | { kind: 'fill'; variable: string; target: NodeTarget }
  | { kind: 'click'; target: NodeTarget }
  | { kind: 'otp'; target: NodeTarget }
  | { kind: 'wait' }
  | { kind: 'done' }
  | {
      kind: 'blocked';
      category: 'challenge' | 'sso' | 'locked' | 'manual' | 'unknown';
      /** The agent's own short account, never containing variable values. */
      reason?: string | null;
    }
  /** A malformed proposal: nothing runs, the model is asked again. */
  | { kind: 'invalid'; issue: string };

/** Model-backed planner for agent (Mo-style) sign-in. */
export interface AgentLoginDriver {
  decide(
    input: AgentLoginStepInput,
    signal: AbortSignal,
  ): Promise<AgentLoginDecision>;
}

/** Bounded so a confused model cannot loop on a sign-in page. */
export const AGENT_LOGIN_MAX_DECISIONS = 12;

export type AuthFlowCompletion =
  'capture_state' | 'task_sign_in' | 'shared_state';

export interface AuthFlowOptions {
  /** Frozen profile. `mode: 'none'` never touches material or the port. */
  profile: AuthProfile;
  /** `shared_state` captures the task login, then ends only its private authority. */
  completion?: AuthFlowCompletion;
  /** Active private authority binding (AUTH-5). */
  binding: AuthSessionBinding;
  runtime: AuthFlowRuntime;
  /** Required for form/storage_state; unused and untouched for `none`. */
  port?: PrivateAuthPort | undefined;
  adapters: AuthFlowAdapters;
  /** Frozen criterion; `storage_state` and `agent` profiles take it from here. */
  criterion?: Criterion | undefined;
  /** Required for `agent` profiles only. */
  agent?: AgentLoginDriver | undefined;
  /** Settle time before a re-observation in agent mode (tests use 0). */
  settleMs?: number | undefined;
  /** Poll interval following one confirmed submit; test fixtures use 0. */
  postSubmitPollMs?: number | undefined;
  newRequestId?: (() => string) | undefined;
  now?: (() => number) | undefined;
}

export type AuthFlowStatus =
  'succeeded' | 'blocked' | 'cancelled' | 'not_required';

export interface AuthFlowStep {
  action: AuthActionName;
  slot: AuthActionSlot;
  status: 'succeeded' | 'failed';
  reasonCode: string;
}

export interface AuthFlowOutcome {
  status: AuthFlowStatus;
  /** Constant machine code only; never a message, page body, or secret. */
  reasonCode: string;
  steps: readonly AuthFlowStep[];
  /** Private capture handle, present only after finish. Not a model value. */
  stateRef: string | null;
  /** Trusted, fixed classifier signal used only by the server breaker. */
  credentialRisk?: true;
  /** Trusted transient provider failure after submit; used to end as model_transient. */
  transientModelFailure?: true;
  /** A partial model reply must end this turn without retry or requeue. */
  receivedContent?: true;
  /** Server-classified refusal because this auth profile version is breaker-open. */
  breakerBlocked?: true;
  /** The sign-in agent's own short account, shown to the user/session AI. */
  detail?: string | null;
}

class Stop extends Error {
  constructor(
    readonly status: AuthFlowStatus,
    readonly code: string,
    readonly detail: string | null = null,
    readonly credentialRisk = false,
    readonly transientModelFailure = false,
    readonly breakerBlocked = false,
    readonly receivedContent = false,
  ) {
    super(code);
  }
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Explicit allowlist: service ErrorCodes, browser executor codes, port abort. */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  ...ERROR_CODES,
  ...Object.values(STABLE_REASON_CODES),
  'CANCELLED',
]);

/**
 * Reads `error.code` without touching `error.message`. A throwing getter or an
 * unknown/raw code (which could be material) becomes null and falls back to a
 * constant code, so no free-form text ever reaches an outcome.
 */
function knownCode(error: unknown): string | null {
  let code: unknown;
  try {
    code =
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
  } catch {
    return null;
  }
  return typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : null;
}

function failure(error: unknown, fallback: string): Stop {
  if (error instanceof Stop) return error;
  const breakerBlocked =
    error &&
    typeof error === 'object' &&
    (error as { breakerBlocked?: unknown }).breakerBlocked === true;
  if (
    breakerBlocked ||
    (error instanceof Error && error.message === AUTH_PROFILE_BREAKER_MESSAGE)
  )
    return new Stop(
      'blocked',
      'AUTH_FAILED',
      AUTH_PROFILE_BREAKER_MESSAGE,
      false,
      false,
      true,
    );
  const credentialRisk =
    error &&
    typeof error === 'object' &&
    (error as { credentialRisk?: unknown }).credentialRisk === true;
  if (credentialRisk)
    return new Stop(
      'blocked',
      'AGENT_LOGIN_BLOCKED',
      AUTH_PROFILE_BREAKER_MESSAGE,
      true,
    );
  const code = knownCode(error);
  if (code === 'CANCELLED' || code === 'USER_CANCELLED') {
    return new Stop('cancelled', 'CANCELLED');
  }
  return new Stop(
    'blocked',
    code ?? fallback,
    technicalDetail(error),
    false,
    false,
    false,
    hasPartialProviderOutput(error),
  );
}

/** Bounded label of the request a trusted primitive refused or could not reach. */
const TECHNICAL_DETAIL_LIMIT = 200;
const TECHNICAL_DETAIL_PATTERN =
  /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) https?:\/\/[^\s?#@]{1,180}$/;

/**
 * A trusted browser primitive may attach one `safeDetail` label to a refused or
 * unreachable auth request: method, origin and path, already stripped of any
 * query, fragment or userinfo by the private gate. Only that shape crosses into
 * an outcome; raw browser or page text never does.
 */
function technicalDetail(error: unknown): string | null {
  let value: unknown;
  try {
    value =
      error && typeof error === 'object'
        ? (error as { safeDetail?: unknown }).safeDetail
        : undefined;
  } catch {
    return null;
  }
  if (typeof value !== 'string' || value.length > TECHNICAL_DETAIL_LIMIT)
    return null;
  return TECHNICAL_DETAIL_PATTERN.test(value) ? value : null;
}

/** Roles a post-submit banner, toast or inline error is rendered with. */
const NOTICE_ROLES = new Set(['alert', 'status', 'dialog', 'tooltip', 'log']);
const NOTICE_LIMIT = 200;
const MAX_NOTICES = 3;
const CREDENTIAL_FAILURE_EVIDENCE =
  /账[号户](?:已|被|即将|可能)?(?:锁定|冻结)|密码(?:错误|不正确|无效|过期)|用户名或密码(?:错误|不正确)|(?:账号|账户)(?:或密码)?错误|账号不存在|锁住|account (?:is )?locked|locked account|lockout|invalid[ ._-]?password|password (?:is )?(?:invalid|expired|incorrect|wrong)|expired password|invalid[ ._-]?credentials|invalid (?:username|user name|account)(?: or)? password/i;

/**
 * Page evidence of a rejected credential after this flow's own submit: a
 * notice that appeared while a submit settled, or visible text that was not on
 * the login page when the flow began. A static hint such as "密码错误5次将锁定"
 * shown before any attempt is not evidence.
 */
function hasObservedCredentialFailure(
  snapshot: BrowserSnapshot,
  notices: readonly string[],
  loginPageText: ReadonlySet<string>,
): boolean {
  if (notices.some((notice) => CREDENTIAL_FAILURE_EVIDENCE.test(notice)))
    return true;
  return snapshot.nodes.some((node) => {
    if (!node.visible) return false;
    if (
      !NOTICE_ROLES.has(node.role) &&
      !['statictext', 'paragraph'].includes(node.role)
    )
      return false;
    if (loginPageText.has(noticeKey(node))) return false;
    return CREDENTIAL_FAILURE_EVIDENCE.test(`${node.name} ${node.text}`);
  });
}

function noticeKey(node: BrowserSnapshot['nodes'][number]): string {
  return `${node.role}\u0000${node.name}\u0000${node.text}`;
}

/** Notice keys already visible before a submit: not new evidence. */
function noticeKeys(snapshot: BrowserSnapshot): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const node of snapshot.nodes ?? []) {
    if (node.visible && NOTICE_ROLES.has(node.role)) keys.add(noticeKey(node));
  }
  return keys;
}

/** First new visible notice text after a submit, flattened and bounded. */
function noticeText(
  snapshot: BrowserSnapshot,
  baseline: ReadonlySet<string>,
): string | null {
  for (const node of snapshot.nodes ?? []) {
    if (!node.visible || !NOTICE_ROLES.has(node.role)) continue;
    if (baseline.has(noticeKey(node))) continue;
    const text = `${node.name || node.text || ''}`.replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, NOTICE_LIMIT);
  }
  return null;
}

function isRecord(value: JsonValue | undefined): value is {
  [key: string]: JsonValue | undefined;
} {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Canonical storage_state material: the JSON string that resolveAuth returns,
 * or a plain approved object. Alternate key names are never accepted, and the
 * value is passed on untouched so the private port's validator (not this
 * adapter) rejects accessors, cycles, and foreign origins.
 */
function isCanonicalStorageState(value: JsonValue | undefined): boolean {
  if (typeof value === 'string') return value.length > 0;
  if (!isRecord(value)) return false;
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

/**
 * Authentication over the private port: navigate, identify and fill fields,
 * submit, optionally complete one OTP, verify success, capture and finish.
 * AI forms can advance once from an account page to a separate password page.
 *
 * Failures stop the flow: no loop, no second OTP request, no fabricated pass.
 * The outcome and every error carry constant codes only. Manual forms use a
 * configured success criterion; AI forms need server-validated success evidence.
 * The real OTP and capture-ticket services are supplied by the trusted
 * adapters, not by the model or this pure flow.
 *
 * Supported scope of this batch:
 * - `form` and `storage_state` profiles over the AUTH-5 private port only.
 * - storage_state material is the canonical `material.storageState` that
 *   LeaseRepository.resolveAuth returns (a JSON string, or a plain approved
 *   object). No other key is accepted, nothing is parsed or normalized here,
 *   and the private port's approved-state validator decides validity.
 * - Targets and criteria come from the frozen profile or trusted AI recognition
 *   (storage_state takes the frozen `criterion` option), using a current snapshot;
 *   a target outside that snapshot, a missing resolver, or a criterion that is
 *   absent or not evaluated is blocked. Criteria that need a model or an image
 *   (semantic/visual) are only as supported as the injected evaluator: they
 *   must answer `not_evaluated`/`unknown` rather than guess.
 * - `none` profiles return not_required without material or a private port.
 * No model ToolCall, no `type_text` password, no distributed exactly-once.
 */
export async function runAuthFlow(
  options: AuthFlowOptions,
  signal: AbortSignal,
): Promise<AuthFlowOutcome> {
  const steps: AuthFlowStep[] = [];
  const mode = options.profile?.mode;
  // Never let evidence assembly throw: a bad copy/freeze lands as an empty
  // step list, and the outcome code still comes from the flow itself.
  const finish = (
    status: AuthFlowStatus,
    reasonCode: string,
    stateRef: string | null = null,
    detail: string | null = null,
    credentialRisk = false,
    transientModelFailure = false,
    breakerBlocked = false,
    receivedContent = false,
  ): AuthFlowOutcome => {
    let frozen: readonly AuthFlowStep[];
    try {
      frozen = freeze(copy(steps));
    } catch {
      frozen = Object.freeze([]);
    }
    return Object.freeze({
      status,
      reasonCode,
      steps: frozen,
      stateRef,
      ...(credentialRisk ? { credentialRisk: true as const } : {}),
      ...(transientModelFailure
        ? { transientModelFailure: true as const }
        : {}),
      ...(breakerBlocked ? { breakerBlocked: true as const } : {}),
      ...(receivedContent ? { receivedContent: true as const } : {}),
      ...(detail ? { detail } : {}),
    });
  };

  // `none` is not an authentication: no material, no port, no adapter call.
  if (mode === 'none') return finish('not_required', 'AUTH_MODE_NONE');
  const port = options.port;
  const { runtime, adapters, binding } = options;
  const newRequestId = options.newRequestId ?? ((): string => randomUUID());
  const now = options.now ?? Date.now;

  function requirePort(): PrivateAuthPort {
    if (!port) throw new Stop('blocked', 'PRIVATE_PORT_MISSING');
    return port;
  }

  function check(): void {
    if (signal.aborted) throw new Stop('cancelled', 'CANCELLED');
  }

  /**
   * Registers the actual fresh observation a locator resolved against: the
   * snapshot is redacted through the private port (already-known secrets only)
   * and then recorded, so the next permit carries that snapshot's real id
   * instead of a rewritten one.
   */
  async function registerFresh(
    observed: AuthFreshObservation,
  ): Promise<NodeTarget> {
    const fresh = observed?.snapshot;
    const target = observed?.target;
    if (
      !fresh ||
      !target ||
      target.snapshotId !== fresh.snapshotId ||
      target.pageId !== fresh.pageId
    ) {
      throw new Stop('blocked', 'TARGET_NOT_IN_SNAPSHOT');
    }
    const frameId = target.frameId ?? 'main';
    const node = fresh.nodes?.find(
      (candidate) =>
        candidate.nodeId === target.nodeId &&
        (candidate.frameId ?? 'main') === frameId,
    );
    if (!node) throw new Stop('blocked', 'TARGET_NOT_FOUND');
    check();
    const redacted = requirePort().redactObservation(fresh);
    if (
      redacted.snapshotId !== fresh.snapshotId ||
      redacted.pageId !== fresh.pageId
    ) {
      throw new Stop('blocked', 'OBSERVATION_MISMATCH');
    }
    try {
      await runtime.recordAuthObservation(redacted);
    } catch (error) {
      throw failure(error, 'OBSERVATION_FAILED');
    }
    return target;
  }

  /**
   * Resolves a target. A trusted adapter may hand back the fresh observation the
   * locator actually used; otherwise the target must belong to the snapshot the
   * flow already holds. A target from another snapshot is refused, never
   * rewritten onto this one.
   */
  async function locateOrNull(
    snapshot: BrowserSnapshot,
    locator: Locator | undefined,
  ): Promise<NodeTarget | null> {
    check();
    if (!locator) throw new Stop('blocked', 'RESOLVER_UNAVAILABLE');
    if (typeof adapters.locateFresh === 'function') {
      let observed: AuthFreshObservation | null;
      try {
        observed = await adapters.locateFresh(snapshot, locator, signal);
      } catch (error) {
        throw failure(error, 'RESOLVER_ERROR');
      }
      if (!observed) return null;
      return registerFresh(observed);
    }
    if (typeof adapters.locate !== 'function') {
      throw new Stop('blocked', 'RESOLVER_UNAVAILABLE');
    }
    let target: NodeTarget | null;
    try {
      target = await adapters.locate(snapshot, locator, signal);
    } catch (error) {
      throw failure(error, 'RESOLVER_ERROR');
    }
    if (!target) return null;
    if (
      target.snapshotId !== snapshot.snapshotId ||
      target.pageId !== snapshot.pageId
    ) {
      throw new Stop('blocked', 'TARGET_NOT_IN_SNAPSHOT');
    }
    return target;
  }

  async function locate(
    snapshot: BrowserSnapshot,
    locator: Locator | undefined,
  ): Promise<NodeTarget> {
    const target = await locateOrNull(snapshot, locator);
    if (!target) throw new Stop('blocked', 'TARGET_NOT_RESOLVED');
    return target;
  }

  function sameTarget(left: NodeTarget, right: NodeTarget): boolean {
    return (
      left.snapshotId === right.snapshotId &&
      left.pageId === right.pageId &&
      left.nodeId === right.nodeId &&
      (left.frameId ?? 'main') === (right.frameId ?? 'main')
    );
  }

  async function grant(
    action: AuthActionName,
    slot: AuthActionSlot,
    target?: NodeTarget,
  ): Promise<AuthPermit> {
    check();
    let permit: AuthPermit;
    try {
      permit = await runtime.grantAuth({
        requestId: newRequestId(),
        sessionId: binding.sessionId,
        action,
        slot,
        ...(target ? { target } : {}),
      });
    } catch (error) {
      throw failure(error, 'GRANT_FAILED');
    }
    if (
      !permit ||
      permit.sessionId !== binding.sessionId ||
      permit.action !== action ||
      permit.slot !== slot ||
      (target !== undefined &&
        (!permit.target || !sameTarget(permit.target, target)))
    ) {
      throw new Stop('blocked', 'GRANT_MISMATCH');
    }
    return permit;
  }

  async function record(
    permit: AuthPermit,
    status: AuthRecordOutcome['status'],
    reasonCode: string,
    fallback: string,
  ): Promise<void> {
    try {
      await runtime.recordAuth(permit, { status, reasonCode });
    } catch (error) {
      throw failure(error, fallback);
    }
  }

  /** One action: grant -> port execution -> record -> observation. */
  async function perform(
    action: AuthActionName,
    slot: AuthActionSlot,
    effect: AuthEffect,
    target?: NodeTarget,
  ): Promise<BrowserSnapshot | null> {
    // In production the Worker heartbeat advances the DB-backed private
    // session TTL. Refresh its browser-side snapshot using only the trusted
    // Runtime (never a model/page-supplied timestamp) before any new grant.
    if (requirePort().renewAuthority) {
      try {
        await requirePort().renewAuthority!();
      } catch (error) {
        throw failure(error, 'LEASE_EXPIRED');
      }
    }
    const permit = await grant(action, slot, target);
    let snapshot: BrowserSnapshot | null;
    try {
      check();
      const result = await requirePort().executeAuth(permit, effect, signal);
      snapshot = result.snapshot;
    } catch (error) {
      const stop = failure(error, 'ACTION_FAILED');
      steps.push({ action, slot, status: 'failed', reasonCode: stop.code });
      await record(
        permit,
        stop.status === 'cancelled' ? 'cancelled' : 'failed',
        stop.code,
        'RECORD_FAILED',
      ).catch(() => undefined);
      throw stop;
    }
    await record(permit, 'succeeded', 'AUTH_ACTION_SUCCEEDED', 'RECORD_FAILED');
    steps.push({
      action,
      slot,
      status: 'succeeded',
      reasonCode: 'AUTH_ACTION_SUCCEEDED',
    });
    if (snapshot) {
      try {
        check();
        await runtime.recordAuthObservation(snapshot);
      } catch (error) {
        throw failure(error, 'OBSERVATION_FAILED');
      }
    }
    return snapshot;
  }

  function requireSnapshot(
    snapshot: BrowserSnapshot | null,
    code = 'SNAPSHOT_MISSING',
  ): BrowserSnapshot {
    if (!snapshot) throw new Stop('blocked', code);
    return snapshot;
  }

  async function criterion(
    snapshot: BrowserSnapshot,
    configured: Criterion | undefined,
  ): Promise<void> {
    const target = configured;
    if (!target || typeof target.id !== 'string' || target.id.length === 0) {
      throw new Stop('blocked', 'CRITERION_NOT_CONFIGURED');
    }
    if (typeof adapters.evaluate !== 'function') {
      throw new Stop('blocked', 'CRITERION_UNSUPPORTED');
    }
    check();
    let result: CriterionResult;
    try {
      result = await adapters.evaluate(snapshot, target, signal);
    } catch (error) {
      throw failure(error, 'CRITERION_UNSUPPORTED');
    }
    if (!result || result.criterionId !== target.id) {
      throw new Stop('blocked', 'CRITERION_RESULT_MISMATCH');
    }
    try {
      await runtime.recordAuthCriterion(snapshot, result);
    } catch (error) {
      throw failure(error, 'CRITERION_RECORD_FAILED');
    }
    if (result.result === 'not_evaluated') {
      throw new Stop('blocked', 'CRITERION_NOT_EVALUATED');
    }
    if (result.result === 'unknown') {
      throw new Stop('blocked', 'CRITERION_UNKNOWN');
    }
    if (result.result !== 'passed') {
      throw new Stop('blocked', 'CRITERION_FAILED');
    }
  }

  /** End a verified task-local sign-in without exporting browser state. */
  async function finishTaskSignIn(): Promise<null> {
    if (!runtime.finishSignIn) throw new Stop('blocked', 'SERVICE_UNAVAILABLE');
    try {
      await runtime.finishSignIn();
    } catch (error) {
      throw failure(error, 'FINISH_FAILED');
    }
    return null;
  }

  /** Finish in-place for a self sign-in; legacy auth jobs capture and finish. */
  async function captureAndFinish(): Promise<string | null> {
    check();
    if (options.completion === 'shared_state') {
      try {
        return await captureAndPublish(true);
      } catch (error) {
        const stop = failure(error, 'CAPTURE_FAILED');
        if (
          signal.aborted ||
          stop.status === 'cancelled' ||
          stop.code === 'LEASE_EXPIRED' ||
          stop.credentialRisk
        )
          throw stop;
        // Fail safe: this login already passed its server-verified success
        // criterion. If the run cannot share it (export/validation/capture
        // refused), the task keeps it task-local, as without shared state;
        // the server then stops electing leaders for this epoch.
        check();
        return finishTaskSignIn();
      }
    }
    return captureAndPublish(false);
  }

  async function captureAndPublish(
    captureForSharedState: boolean,
  ): Promise<string | null> {
    if (options.completion === 'task_sign_in') return finishTaskSignIn();
    if (requirePort().renewAuthority) {
      try {
        await requirePort().renewAuthority!();
      } catch (error) {
        throw failure(error, 'LEASE_EXPIRED');
      }
    }
    let granted: AuthExportGrant;
    try {
      granted = await runtime.issueCaptureGrant();
    } catch (error) {
      throw failure(error, 'CAPTURE_GRANT_FAILED');
    }
    if (
      !granted ||
      typeof granted.grantId !== 'string' ||
      granted.grantId.length === 0 ||
      granted.sessionId !== binding.sessionId
    ) {
      throw new Stop('blocked', 'CAPTURE_GRANT_MISMATCH');
    }
    let state: ApprovedAuthState;
    try {
      state = await requirePort().exportAuthState(granted, signal);
    } catch (error) {
      throw failure(error, 'EXPORT_FAILED');
    }
    if (captureForSharedState) {
      if (!runtime.captureAndFinishSharedState)
        throw new Stop('blocked', 'SERVICE_UNAVAILABLE');
      try {
        const receipt = await runtime.captureAndFinishSharedState(
          granted,
          state,
        );
        const stateRef = receipt?.stateRef;
        if (typeof stateRef !== 'string' || stateRef.length === 0)
          throw new Stop('blocked', 'CAPTURE_RECEIPT_INVALID');
        return stateRef;
      } catch (error) {
        throw failure(error, 'CAPTURE_FAILED');
      }
    }
    let receipt: AuthCaptureReceipt;
    try {
      receipt = await runtime.captureAuthState(granted, state);
    } catch (error) {
      throw failure(error, 'CAPTURE_FAILED');
    }
    const stateRef = receipt?.stateRef;
    if (typeof stateRef !== 'string' || stateRef.length === 0) {
      throw new Stop('blocked', 'CAPTURE_RECEIPT_INVALID');
    }
    check();
    try {
      await runtime.finishAuth(stateRef);
    } catch (error) {
      throw failure(error, 'FINISH_FAILED');
    }
    return stateRef;
  }

  async function material(): Promise<CredentialMaterial> {
    check();
    let value: CredentialMaterial;
    try {
      value = await runtime.material();
    } catch (error) {
      throw failure(error, 'MATERIAL_UNAVAILABLE');
    }
    if (!value || value.mode !== mode) {
      throw new Stop('blocked', 'MATERIAL_MODE_MISMATCH');
    }
    if (
      typeof value.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(value.expiresAt)) ||
      Date.parse(value.expiresAt) <= now()
    ) {
      throw new Stop('blocked', 'MATERIAL_EXPIRED');
    }
    return value;
  }

  async function formFlow(): Promise<string | null> {
    const form = options.profile.formConfig;
    if (!form) throw new Stop('blocked', 'FORM_CONFIG_MISSING');
    const ai = form.detectionMode === 'ai';
    const field = async (
      snapshot: BrowserSnapshot,
      slot: 'username' | 'password' | 'submit' | 'otp',
      locator: Locator | undefined,
      optional = false,
    ): Promise<NodeTarget | null> => {
      if (!ai)
        return optional
          ? locateOrNull(snapshot, locator)
          : locate(snapshot, locator);
      if (!adapters.identify) throw new Stop('blocked', 'RESOLVER_UNAVAILABLE');
      const observed = await adapters.identify(snapshot, slot, signal);
      if (observed) return registerFresh(observed);
      if (optional) return null;
      throw new Stop('blocked', 'TARGET_NOT_RESOLVED');
    };
    const value = await material();
    const username = value.material?.username;
    const password = value.material?.password;
    if (
      typeof username !== 'string' ||
      username.length === 0 ||
      typeof password !== 'string' ||
      password.length === 0
    ) {
      throw new Stop('blocked', 'MATERIAL_INVALID');
    }
    // Register the known credentials before any browser effect: the first
    // snapshot after the login navigation may already show an auto-filled
    // username/password, and the port can only redact what it knows.
    requirePort().primeSensitiveValues([username, password]);
    const landed = requireSnapshot(
      await perform('navigate_auth', 'login_url', { kind: 'navigate' }),
    );
    const filledUser = requireSnapshot(
      await perform(
        'fill_credential',
        'username',
        { kind: 'fill', secret: username },
        (await field(landed, 'username', form.usernameTarget))!,
      ),
    );
    let passwordPage = filledUser;
    let passwordTarget = await field(
      passwordPage,
      'password',
      form.passwordTarget,
      ai,
    );
    if (!passwordTarget && ai) {
      // Ordinary two-step login: account -> Next -> password. This stays
      // inside the private auth permit path and never executes model tools.
      passwordPage = requireSnapshot(
        await perform(
          'submit_auth',
          'submit',
          { kind: 'submit' },
          (await field(passwordPage, 'submit', form.submitTarget))!,
        ),
      );
      passwordTarget = await field(
        passwordPage,
        'password',
        form.passwordTarget,
      );
    }
    if (!passwordTarget) throw new Stop('blocked', 'TARGET_NOT_RESOLVED');
    const filledPassword = requireSnapshot(
      await perform(
        'fill_credential',
        'password',
        { kind: 'fill', secret: password },
        passwordTarget,
      ),
    );
    const breakerEvidence = (
      snapshot: BrowserSnapshot,
      baseline: BrowserSnapshot,
    ) => {
      const notice = noticeText(snapshot, noticeKeys(baseline));
      return hasObservedCredentialFailure(
        snapshot,
        notice ? [notice] : [],
        new Set(baseline.nodes.filter((node) => node.visible).map(noticeKey)),
      );
    };
    let current = requireSnapshot(
      await perform(
        'submit_auth',
        'submit',
        { kind: 'submit' },
        (await field(filledPassword, 'submit', form.submitTarget))!,
      ),
    );
    if (breakerEvidence(current, filledPassword))
      throw new Stop(
        'blocked',
        'AGENT_LOGIN_BLOCKED',
        AUTH_PROFILE_BREAKER_MESSAGE,
        true,
      );
    if (adapters.observe) {
      current = await observeFresh();
      if (breakerEvidence(current, filledPassword))
        throw new Stop(
          'blocked',
          'AGENT_LOGIN_BLOCKED',
          AUTH_PROFILE_BREAKER_MESSAGE,
          true,
        );
    }
    // At most one OTP wait, and only when the profile configures an otpTarget
    // that resolves in the current snapshot. A later criterion failure never
    // returns here.
    if (form.otpTarget || ai) {
      const otpTarget = await field(current, 'otp', form.otpTarget, true);
      if (otpTarget) {
        check();
        let otp: AuthOtpMaterial;
        try {
          otp = await runtime.pauseForOtp();
        } catch (error) {
          throw failure(error, 'OTP_UNAVAILABLE');
        }
        const code = otp?.code;
        if (typeof code !== 'string' || code.length === 0) {
          throw new Stop('blocked', 'OTP_UNAVAILABLE');
        }
        const filledOtp = requireSnapshot(
          await perform(
            'fill_credential',
            'otp',
            { kind: 'fill', secret: code },
            otpTarget,
          ),
        );
        current = requireSnapshot(
          await perform(
            'submit_auth',
            'submit',
            { kind: 'submit' },
            (await field(filledOtp, 'submit', form.submitTarget))!,
          ),
        );
        if (breakerEvidence(current, filledOtp))
          throw new Stop(
            'blocked',
            'AGENT_LOGIN_BLOCKED',
            AUTH_PROFILE_BREAKER_MESSAGE,
            true,
          );
        if (adapters.observe) {
          current = await observeFresh();
          if (breakerEvidence(current, filledOtp))
            throw new Stop(
              'blocked',
              'AGENT_LOGIN_BLOCKED',
              AUTH_PROFILE_BREAKER_MESSAGE,
              true,
            );
        }
      }
    }
    if (ai) {
      if (!adapters.evaluateAiSuccess)
        throw new Stop('blocked', 'CRITERION_UNSUPPORTED');
      const observed = await adapters.evaluateAiSuccess(current, signal);
      check();
      const clean = requirePort().redactObservation(observed.snapshot);
      if (
        clean.pageId !== current.pageId ||
        observed.result.criterionId !== 'login_success' ||
        observed.result.result !== 'passed' ||
        observed.result.evidenceRefs.length === 0 ||
        !observed.result.evidenceRefs.every((ref) => ref === clean.snapshotId)
      )
        throw new Stop('blocked', 'CRITERION_FAILED');
      await runtime.recordAuthObservation(clean);
      await runtime.recordAuthCriterion(clean, observed.result);
    } else {
      await criterion(current, form.successCriterion);
    }
    return captureAndFinish();
  }

  /**
   * Re-reads the page after it settles. The observation is redacted with the
   * already-known secrets and registered before any permit may cite it.
   */
  async function observeFresh(): Promise<BrowserSnapshot> {
    check();
    if (typeof adapters.observe !== 'function') {
      throw new Stop('blocked', 'RESOLVER_UNAVAILABLE');
    }
    const settle = options.settleMs ?? 800;
    if (settle > 0) {
      try {
        await delay(settle, undefined, { signal });
      } catch {
        throw new Stop('cancelled', 'CANCELLED');
      }
    }
    let fresh: BrowserSnapshot;
    try {
      fresh = await adapters.observe(signal);
    } catch (error) {
      throw failure(error, 'OBSERVATION_FAILED');
    }
    const redacted = requirePort().redactObservation(fresh);
    if (redacted.snapshotId !== fresh.snapshotId) {
      throw new Stop('blocked', 'OBSERVATION_MISMATCH');
    }
    try {
      check();
      await runtime.recordAuthObservation(redacted);
    } catch (error) {
      throw failure(error, 'OBSERVATION_FAILED');
    }
    return redacted;
  }

  /**
   * Mo-style sign-in: the model reads the instructions, the variable names and
   * the redacted page, and proposes one step at a time. Values are substituted
   * here, inside the private port; the model never receives them. The agent
   * judges success; the server only binds it to a registered observation.
   */
  async function agentFlow(): Promise<string | null> {
    const config = options.profile.agentConfig;
    if (!config) throw new Stop('blocked', 'AGENT_CONFIG_MISSING');
    const driver = options.agent;
    if (!driver || typeof driver.decide !== 'function') {
      throw new Stop('blocked', 'AGENT_DRIVER_MISSING');
    }
    const value = await material();
    const values = new Map<string, string>();
    for (const variable of config.variables) {
      const secret = value.material?.[variable.name];
      if (typeof secret !== 'string' || secret.length === 0) {
        throw new Stop('blocked', 'MATERIAL_INVALID');
      }
      values.set(variable.name, secret);
    }
    // Sensitive values are scrubbed from every observation, including the
    // first one after navigation (auto-filled or echoed fields).
    // Every variable is private, including an account name marked non-sensitive.
    const privateValues = [...values.values()];
    requirePort().primeSensitiveValues(privateValues);
    requireSnapshot(
      await perform('navigate_auth', 'login_url', { kind: 'navigate' }),
    );
    // SPA hydration commonly mutates the login form after domcontentloaded.
    // Observe after the initial settle instead of letting the model act on the
    // navigation-time snapshot. The first snapshot still records navigation.
    let current = await observeFresh();
    // Text already on the login page before any attempt (hints, banners).
    const loginPageText = new Set(
      current.nodes.filter((node) => node.visible).map(noticeKey),
    );
    // Login URL can be frozen on the auth profile rather than agentConfig.
    // Bind the baseline to the actually navigated browser observation.
    const loginLocation = new URL(current.displayUrl);
    const history: AgentLoginHistoryEntry[] = [];
    let issue: string | null = null;
    let otpUsed = false;
    let staleReobservations = 0;
    let stalledAfterSubmit = false;
    let lastSubmittedTarget: string | null = null;
    // Sign-in notices that appeared while a submit settled and were gone from
    // the final observation. They stay for the rest of this flow so the last
    // decision can still explain a stalled or rejected sign-in.
    const notices: string[] = [];
    function rememberNotice(text: string | null): void {
      if (text && !notices.includes(text) && notices.length < MAX_NOTICES)
        notices.push(text);
    }
    const loginFormVisible = (snapshot: BrowserSnapshot) =>
      snapshot.nodes.some((node) => node.role === 'password' && node.visible);
    const sameLoginForm = (snapshot: BrowserSnapshot) =>
      new URL(snapshot.displayUrl).origin === loginLocation.origin &&
      new URL(snapshot.displayUrl).pathname === loginLocation.pathname &&
      loginFormVisible(snapshot);
    // Read-only, bounded settlement after a known successful click. No extra
    // model request, auth permit, credential fill or submit is issued here.
    async function settleAfterSubmit(
      before: BrowserSnapshot,
    ): Promise<BrowserSnapshot> {
      const baseline = noticeKeys(before);
      let observed = await observeFresh();
      rememberNotice(noticeText(observed, baseline));
      const pollMs = options.postSubmitPollMs ?? 600;
      for (let attempt = 0; attempt < 5 && sameLoginForm(observed); attempt++) {
        check();
        if (pollMs > 0) {
          try {
            await delay(pollMs, undefined, { signal });
          } catch {
            throw new Stop('cancelled', 'CANCELLED');
          }
        }
        observed = await observeFresh();
        rememberNotice(noticeText(observed, baseline));
      }
      stalledAfterSubmit = sameLoginForm(observed);
      return observed;
    }
    for (let round = 0; round < AGENT_LOGIN_MAX_DECISIONS; round++) {
      check();
      let decision: AgentLoginDecision;
      let retries = 0;
      for (;;) {
        try {
          decision = await driver.decide(
            {
              instructions: config.instructions,
              variables: config.variables,
              snapshot: current,
              history,
              issue,
              ...(notices.length > 0 ? { notices: [...notices] } : {}),
            },
            signal,
          );
          break;
        } catch (error) {
          const stopped = failure(error, 'AGENT_DECISION_FAILED');
          const afterSubmit = history.some((entry) => entry.action === 'click');
          const transient =
            stopped.code === 'MODEL_TIMEOUT' ||
            stopped.code === 'SERVICE_UNAVAILABLE';
          if (
            afterSubmit &&
            transient &&
            !stopped.receivedContent &&
            retries < 2
          ) {
            const backoffMs = retries === 0 ? 300 : 900;
            retries += 1;
            try {
              await delay(backoffMs, undefined, { signal });
            } catch {
              throw new Stop('cancelled', 'CANCELLED');
            }
            check();
            continue;
          }
          if (afterSubmit && transient)
            throw new Stop(
              'blocked',
              stopped.code,
              stopped.detail,
              false,
              true,
              false,
              stopped.receivedContent,
            );
          throw stopped;
        }
      }
      check();
      issue = null;
      if (decision.kind === 'invalid') {
        issue = decision.issue;
        continue;
      }
      if (decision.kind === 'blocked') {
        // The agent's own conclusion stands, as in Mo: no server recheck or
        // page heuristic overrides it. Its short reason reaches the user.
        // Never log the free-form model reason, page text or credentials.
        console.warn(
          JSON.stringify({
            event: 'auth.agent.model_blocked',
            runId: binding.runId,
            category: decision.category,
            firstDecision: history.length === 0,
            snapshotTruncated: current.truncated,
          }),
        );
        // Only a submit made by this flow can be rejected for its
        // credentials; the breaker never opens on a pre-submit page.
        if (
          decision.category === 'locked' &&
          history.some((entry) => entry.action === 'click') &&
          hasObservedCredentialFailure(current, notices, loginPageText)
        )
          throw new Stop(
            'blocked',
            'AGENT_LOGIN_BLOCKED',
            AUTH_PROFILE_BREAKER_MESSAGE,
            true,
          );
        let detail = decision.reason ?? '';
        for (const value of privateValues) {
          detail = detail.split(value).join('•');
          detail = detail.split(encodeURIComponent(value)).join('•');
        }
        throw new Stop('blocked', 'AGENT_LOGIN_BLOCKED', detail || null);
      }
      if (decision.kind === 'wait') {
        history.push({ action: 'wait' });
        current = await observeFresh();
        continue;
      }
      if (decision.kind === 'done') {
        // Record the agent's decision on the settled page it now shows.
        const settled = await observeFresh();
        await criterion(settled, options.criterion);
        return captureAndFinish();
      }
      const target = decision.target;
      const node =
        target &&
        target.snapshotId === current.snapshotId &&
        target.pageId === current.pageId
          ? current.nodes.find(
              (candidate) =>
                candidate.nodeId === target.nodeId &&
                (candidate.frameId ?? 'main') === (target.frameId ?? 'main'),
            )
          : undefined;
      if (!node || !node.visible || !node.enabled) {
        // Proposals are never rewritten onto another node. Ask again.
        issue = 'TARGET_INVALID';
        continue;
      }
      // A model decision can take seconds while reactive UI changes. Validate
      // the exact snapshot-backed target read-only before any auth permit,
      // reservation or browser mutation. Never retry after a granted action:
      // it could already have executed even when its outcome is unknown.
      if (adapters.preflightTarget) {
        let ready: boolean;
        try {
          ready = await adapters.preflightTarget(target, signal);
        } catch (error) {
          throw failure(error, 'TARGET_PREFLIGHT_FAILED');
        }
        if (!ready) {
          if (++staleReobservations > 3)
            throw new Stop('blocked', 'TARGET_STALE');
          issue = 'TARGET_STALE';
          current = await observeFresh();
          continue;
        }
      }
      staleReobservations = 0;
      const label = `${node.role}:${node.name}`.slice(0, 120);
      if (decision.kind === 'fill') {
        const secret = values.get(decision.variable);
        if (!secret) {
          issue = 'UNKNOWN_VARIABLE';
          continue;
        }
        current = requireSnapshot(
          await perform(
            'fill_credential',
            'variable',
            { kind: 'fill', secret },
            target,
          ),
        );
        history.push({
          action: 'fill',
          variable: decision.variable,
          nodeId: target.nodeId,
          label,
        });
        stalledAfterSubmit = false;
      } else if (decision.kind === 'click') {
        // Re-clicking the same submit control after a stalled login may
        // duplicate unknown effects such as login attempts or OTP delivery.
        // Only a changed form or a different explicit step can proceed.
        // Another identical submit could lock the account; the agent is told
        // and decides the next step (usually reporting why it is blocked).
        if (stalledAfterSubmit && lastSubmittedTarget === target.nodeId) {
          issue = 'SUBMIT_ALREADY_TRIED';
          continue;
        }
        requireSnapshot(
          await perform('submit_auth', 'submit', { kind: 'submit' }, target),
        );
        lastSubmittedTarget = target.nodeId;
        history.push({ action: 'click', nodeId: target.nodeId, label });
        current = await settleAfterSubmit(current);
      } else {
        // At most one code per session; the user types it in the run page.
        if (otpUsed) throw new Stop('blocked', 'OTP_UNAVAILABLE');
        otpUsed = true;
        let otp: AuthOtpMaterial;
        try {
          otp = await runtime.pauseForOtp();
        } catch (error) {
          throw failure(error, 'OTP_UNAVAILABLE');
        }
        const code = otp?.code;
        if (typeof code !== 'string' || code.length === 0) {
          throw new Stop('blocked', 'OTP_UNAVAILABLE');
        }
        privateValues.push(code);
        current = requireSnapshot(
          await perform(
            'fill_credential',
            'otp',
            { kind: 'fill', secret: code },
            target,
          ),
        );
        history.push({ action: 'otp', nodeId: target.nodeId, label });
        stalledAfterSubmit = false;
      }
    }
    throw new Stop('blocked', 'AGENT_STEP_LIMIT');
  }

  async function storageFlow(): Promise<string | null> {
    const value = await material();
    // resolveAuth ships `{storageState: "<json>"}`; that exact key is the only
    // accepted source, and the private port validates the raw shape.
    const state = value.material?.storageState;
    if (!isCanonicalStorageState(state)) {
      throw new Stop('blocked', 'MATERIAL_INVALID');
    }
    // Injection goes through the private port only; it never navigates.
    await perform('import_storage_state', 'storage_state', {
      kind: 'prepare_state',
      state,
    });
    const landed = requireSnapshot(
      await perform('navigate_auth', 'login_url', { kind: 'navigate' }),
    );
    // A storage_state profile carries no formConfig, so the caller supplies the
    // frozen criterion; without one the flow is blocked, never passed.
    await criterion(landed, options.criterion);
    return captureAndFinish();
  }

  try {
    if (mode !== 'form' && mode !== 'storage_state' && mode !== 'agent') {
      throw new Stop('blocked', 'AUTH_MODE_UNSUPPORTED');
    }
    if (!options.profile) throw new Stop('blocked', 'AUTH_PROFILE_MISSING');
    if (options.profile.status !== 'active') {
      throw new Stop('blocked', 'AUTH_PROFILE_NOT_ACTIVE');
    }
    if (binding?.status !== 'active' || !binding.sessionId) {
      throw new Stop('blocked', 'SESSION_NOT_ACTIVE');
    }
    // The port instance must belong to the same session as the binding.
    if (requirePort().sessionId !== binding.sessionId) {
      throw new Stop('blocked', 'SESSION_MISMATCH');
    }
    const stateRef =
      mode === 'form'
        ? await formFlow()
        : mode === 'agent'
          ? await agentFlow()
          : await storageFlow();
    return finish('succeeded', 'AUTH_SUCCEEDED', stateRef);
  } catch (error) {
    const stop = failure(error, 'AUTH_FLOW_ERROR');
    return finish(
      stop.status,
      stop.code,
      null,
      stop.detail,
      stop.credentialRisk,
      stop.transientModelFailure,
      stop.breakerBlocked,
      stop.receivedContent,
    );
  } finally {
    // The private authority ends on every path; task-local browser state stays
    // in its context, with known values redacted for the rest of that task.
    try {
      await port?.close();
    } catch {
      // Closing cannot change an outcome that is already decided.
    }
  }
}
