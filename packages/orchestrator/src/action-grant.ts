import type {
  ActionDenialCode,
  BrowserSnapshot,
  NodeTarget,
  SnapshotNode,
  ToolCall,
} from '@localqa/contracts';
import {
  hashPayload,
  StorageError,
  type BusinessWriteKind,
} from '@localqa/storage';
import {
  isButtonLikeNode,
  isNonInputInteraction,
  withinWriteScope,
} from '@localqa/browser';
import {
  isHiddenInput,
  isReleasedSensitiveTool,
  isSensitiveInput,
} from './signed-out-input.js';

/** Buttons that submit or mutate business data in a non-submitting run. */
const DESTRUCTIVE_TARGET_TEXT =
  /删除|新增|新建|创建|保存|提交|发送|购买|支付|启用|停用|禁用|授权|重置|发布|\b(delete|remove|create|save|submit|send|purchase|enable|disable|reset|publish)\b/i;

/** True when activating this node submits or mutates business data. */
export function mutationIntent(
  node: Pick<SnapshotNode, 'name' | 'text' | 'inputType'>,
): boolean {
  return (
    node.inputType === 'submit' ||
    DESTRUCTIVE_TARGET_TEXT.test(`${node.name} ${node.text}`)
  );
}

export type { BusinessWriteKind } from '@localqa/storage';

// Unlike the policy's broad refusal heuristic, ledger tracking needs a clear
// action label. A navigation word in the object of a write (删除菜单, Delete
// history) does not make that write a navigation action.
const WRITE_ACTION_LABELS = [
  ['submit', /^(?:提交|submit\b)/i],
  ['save', /^(?:保存|save\b)/i],
  ['create', /^(?:新增|新建|创建|create\b)/i],
  ['delete', /^(?:删除|移除|(?:delete|remove)\b)/i],
  ['send', /^(?:发送|send\b)/i],
  [
    'update',
    /^(?:更新|购买|支付|付款|启用|停用|禁用|授权|重置|发布|撤销|(?:update|purchase|pay|enable|disable|authorize|reset|publish|revoke)\b)/i,
  ],
] as const;
const CONFIRM_LABEL = /^(?:确认|确定|confirm\b)[\s:,&–—-]*/i;
// These are complete local verb/object pairs, not prefixes such as 提交查询
// (which must not exempt 提交查询结果 or Submit search results).
const LOCAL_CONTROL_LABEL =
  /^(?:(?:重置|确认|确定|提交)\s*:?\s*(?:筛选|查询|搜索|选择)(?:条件)?|重置表单|(?:reset|confirm|submit)(?: |\s*:\s*)(?:(?:the|all) )?(?:filters?|query|search|selection)|reset (?:the )?form)$/i;
// A few established nominal titles contain an otherwise mutating verb. Match
// the whole title, optionally with a numeric badge, never just its last word.
const NAVIGATION_TITLE =
  /^(?:(?:保存|发布)(?:记录(?:列表|详情)|历史(?:记录)?)|授权管理|列表|详情|历史(?:记录)?|管理|菜单|标签页|选项卡|(?:save|publish) history|history|management|menu|tabs?|records? (?:list|details))(?:\s*\d+\+?|\s*\(\d+\+?\))?$/i;
const PAGINATION_LABEL =
  /^(?:上一页|下一页|首页|末页|第一页|最后一页|第\d+页|(?:next|prev(?:ious)?|first|last) page|page \d+)$/i;
const READ_ACTION_LABELS = [
  /^(?:(?:执行)?(?:查询|搜索)|查看|浏览)[\p{L}\p{N}\s()&/+-]*$/u,
  /^(?:(?:(?:run|execute) )?(?:query|search)|view|browse|show)(?: [\p{L}\p{N}][\p{L}\p{N}\s()&/+-]*)?$/iu,
];

function writeActionKind(label: string): BusinessWriteKind | null {
  const action = label.replace(CONFIRM_LABEL, '');
  return (
    WRITE_ACTION_LABELS.find(([, pattern]) => pattern.test(action))?.[0] ??
    (action !== label ? 'confirm' : null)
  );
}

function isReadActionLabel(label: string): boolean {
  // The leading verb is a query/view, with an optional object that can name a
  // write (查看删除历史记录). Don't use this POST exception for a compound
  // command that explicitly joins a write, e.g. 查询并删除 or Search and delete.
  return (
    READ_ACTION_LABELS.some((pattern) => pattern.test(label)) &&
    !label
      .split(/并且?|然后|[&/+]|\b(?:and|then)\b/i)
      .slice(1)
      .some((clause) => writeActionKind(clause.trim()) !== null)
  );
}

function normalizeActionLabel(label: string): string {
  return label
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '')
    .replace(/\s*[.!?:。！？…]+$/, '');
}

function actionLabel(node: SnapshotNode): string {
  const text = normalizeActionLabel(node.text);
  if (/[\p{L}\p{N}]/u.test(text)) return text;
  // The snapshot records displayed input-button captions separately so that
  // they do not change policy labels. Never use the value of an editable or
  // sensitive control.
  const caption =
    !isSensitiveInput(node) &&
    ['button', 'submit', 'reset'].includes(node.inputType ?? '')
      ? normalizeActionLabel(node.value ?? '')
      : '';
  if (/[\p{L}\p{N}]/u.test(caption)) return caption;
  // Only absent/decorative text permits a name fallback. Snapshot names prefer
  // data-testid/data-test to accessibility metadata, so those IDs are not
  // evidence of the displayed action (even on an icon-only button).
  return node.nodeId.startsWith('testid_')
    ? ''
    : normalizeActionLabel(node.name);
}

function hasNativeButtonType(node: SnapshotNode): boolean {
  return isButtonLikeNode({ inputType: node.inputType ?? null });
}

const SINGLE_LINE_INPUT_TYPES = new Set([
  'text',
  'email',
  'tel',
  'url',
  'search',
  'number',
  'password',
]);

function ownedOperableNode(
  owned: BrowserSnapshot,
  frameId: string,
  nodeId: string,
): SnapshotNode | null {
  const [node, duplicate] = owned.nodes.filter(
    (candidate) => candidate.nodeId === nodeId && candidate.frameId === frameId,
  );
  return node &&
    !duplicate &&
    node.visible &&
    node.enabled &&
    !isHiddenInput(node)
    ? node
    : null;
}

/** Classify a potential business write using only the task's owned observation. */
export function classifyBusinessWrite(
  call: ToolCall,
  owned: BrowserSnapshot | null | undefined,
): BusinessWriteKind | null {
  if (
    call.name !== 'click' &&
    (call.name !== 'press' || call.args.key !== 'Enter')
  )
    return null;
  const { target } = call.args;
  if (
    !owned ||
    owned.snapshotId !== target.snapshotId ||
    owned.pageId !== target.pageId
  )
    return null;

  let node = ownedOperableNode(owned, target.frameId ?? 'main', target.nodeId);
  if (!node) return null;
  if (call.name === 'press') {
    // The policy also records an equivalent for native textareas, even with an
    // ARIA role override. Only single-line inputs with that hint have an
    // inputType. Enter in a textarea inserts a newline instead.
    if (!node.inputType && (node.role === 'textarea' || node.enterButtonNodeId))
      return null;
    if (SINGLE_LINE_INPUT_TYPES.has(node.inputType ?? '')) {
      // Native single-line inputs use the recorded equivalent even when an
      // ARIA role makes the input itself look button-like.
      node = node.enterButtonNodeId
        ? ownedOperableNode(owned, node.frameId, node.enterButtonNodeId)
        : null;
      if (
        !node ||
        (node.isDangerousMutation !== true &&
          !hasNativeButtonType(node) &&
          !(node.role === 'button' && !node.inputType))
      )
        return null;
    } else if (
      node.isDangerousMutation !== true &&
      node.role !== 'menuitem' &&
      !isButtonLikeNode(node)
    )
      return null;
  }

  // The field receiving Enter may be sensitive. Only the resolved activation
  // control supplies classification evidence; never classify a private control
  // by its own label or value. The caller still applies the original policy.
  if (isSensitiveInput(node)) return null;

  // A true POST hint is native submitter evidence, independent of the ARIA
  // role. A native button with role=link can be an equivalent; an actual link
  // with no native button evidence cannot. For label-only inference keep the
  // semantic whitelist (an ordinary tab implemented as a button is not a write).
  if (
    node.isDangerousMutation !== true &&
    node.role !== 'button' &&
    node.role !== 'link' &&
    node.role !== 'menuitem' &&
    !(node.role === node.inputType && hasNativeButtonType(node))
  )
    return null;

  const label = actionLabel(node);
  if (node.inputType === 'reset' && /^(?:重置|reset)$/i.test(label))
    return null;
  if (
    LOCAL_CONTROL_LABEL.test(label) ||
    NAVIGATION_TITLE.test(label) ||
    PAGINATION_LABEL.test(label)
  )
    return null;
  const kind = writeActionKind(label);
  if (kind) return kind;
  // A POST can be a read-only query. The read action must lead the phrase,
  // rather than occur inside the object of the already-recognized write.
  if (isReadActionLabel(label)) return null;
  // HTML buttons default to type=submit even when they have no form at all.
  return node.isDangerousMutation === true ? 'submit' : null;
}

export interface TargetGrantInput {
  target: NodeTarget;
  /** The recorded snapshot the model cited, when this task owns it. */
  owned: BrowserSnapshot | null | undefined;
  /** Result hash of this task's latest succeeded non-capture action. */
  latestResultHash: string | null | undefined;
  call: ToolCall;
  /** Trusted signed-out lane: immutable case requiresLogin=false, or a
   * server-dispatched explorer with result.signedOut=true. Never client input. */
  signedOutCase: boolean;
  actionPolicy: string;
  writeScope: readonly string[];
}

export interface TargetGrantDecision {
  /** The first refusal, in precedence order; null when the target is allowed. */
  denial: ActionDenialCode | null;
  /** The cited snapshot node, when it exists (used for a safe denial trace). */
  node: SnapshotNode | null;
  /** The signed-out lane may type into this sensitive input (check secrets). */
  releasedSensitive: boolean;
  /**
   * The equivalent button a plain Enter was judged against, when the press
   * rule used one. Carried into the denial trace so a refusal names it.
   */
  enterButton: SnapshotNode | null;
}

/**
 * Classifies a target action against the action ledger's rules. Kept pure so
 * every refusal reason is testable without PostgreSQL; the caller supplies the
 * recorded snapshot and the latest result hash it read in the same transaction.
 */
export function evaluateTargetGrant(
  input: TargetGrantInput,
): TargetGrantDecision {
  const { target, owned, latestResultHash, call } = input;
  const node =
    owned?.nodes.find(
      (candidate) =>
        candidate.nodeId === target.nodeId &&
        candidate.frameId === (target.frameId ?? 'main'),
    ) ?? null;
  if (!owned || owned.pageId !== target.pageId || !node)
    return {
      denial: 'TARGET_NOT_FOUND',
      node,
      releasedSensitive: false,
      enterButton: null,
    };
  if (!node.visible)
    return {
      denial: 'TARGET_HIDDEN',
      node,
      releasedSensitive: false,
      enterButton: null,
    };
  if (!node.enabled)
    return {
      denial: 'TARGET_DISABLED',
      node,
      releasedSensitive: false,
      enterButton: null,
    };
  // The model must act on the observation its latest action produced. The
  // browser layer re-proves DOM identity inside that snapshot, but the
  // sensitive/hidden classification below is only trustworthy for the state
  // the model actually saw last.
  if (
    latestResultHash !==
    hashPayload({ status: 'succeeded', snapshot: owned, evidence: [] })
  )
    return {
      denial: 'VERSION_CONFLICT',
      node,
      releasedSensitive: false,
      enterButton: null,
    };

  const hiddenInput = isHiddenInput(node);
  const sensitiveInput = isSensitiveInput(node);
  // Mo's subagents may TYPE into a password box. Only a session-managed
  // smoke run's immutable signed-out case (requiresLogin=false) may do so,
  // and only with a value that is not a saved credential.
  const releasedSensitive =
    sensitiveInput &&
    !hiddenInput &&
    input.signedOutCase &&
    isReleasedSensitiveTool(call.name);
  // A plain Enter is judged exactly like clicking the button it would
  // activate: the target itself when it is button-like, else the snapshot's
  // recorded equivalent button. Modifier combinations stay refused; Space is
  // left to the browser layer, which refuses it.
  let enterButton: SnapshotNode | null = null;
  let outOfScopeMutation = false;
  const outsideWriteScope = !withinWriteScope(
    owned.displayUrl,
    input.actionPolicy === 'approved_workflows' ? input.writeScope : [],
  );
  if (outsideWriteScope && call.name === 'click')
    outOfScopeMutation = mutationIntent(node);
  if (outsideWriteScope && call.name === 'press') {
    const key = String(call.args.key ?? '').toLowerCase();
    if (key === 'enter' || key === 'numpadenter') {
      if (isButtonLikeNode(node)) {
        outOfScopeMutation = mutationIntent(node);
      } else {
        enterButton =
          owned.nodes.find(
            (candidate) =>
              candidate.nodeId === node.enterButtonNodeId &&
              candidate.frameId === node.frameId,
          ) ?? null;
        if (enterButton && enterButton.visible && enterButton.enabled)
          outOfScopeMutation = mutationIntent(enterButton);
        else
          // No unambiguous, usable equivalent button: refuse, as before. A
          // found-but-unusable button is still named in the denial trace.
          outOfScopeMutation = true;
      }
    } else if (/(?:^|\+)(?:enter|numpadenter)$/.test(key)) {
      outOfScopeMutation = true;
    }
  }
  if (hiddenInput)
    return {
      denial: 'HIDDEN_INPUT_FORBIDDEN',
      node,
      releasedSensitive,
      enterButton,
    };
  if (sensitiveInput && !releasedSensitive && !isNonInputInteraction(call))
    return {
      denial: 'SENSITIVE_INPUT_FORBIDDEN',
      node,
      releasedSensitive,
      enterButton,
    };
  if (outOfScopeMutation)
    return {
      denial: 'OUT_OF_SCOPE_MUTATION',
      node,
      releasedSensitive,
      enterButton,
    };
  return { denial: null, node, releasedSensitive, enterButton };
}

/**
 * A grant-stage refusal that also carries a bounded, value-free description of
 * the target node. The Worker copies that description into its denial trace;
 * it is never part of the error message, a ToolResult or an event.
 */
export function actionDenied(
  code: ActionDenialCode,
  node?: Pick<SnapshotNode, 'role' | 'name'> | null,
  enterButton?: Pick<SnapshotNode, 'role' | 'name'> | null,
): StorageError {
  // A StorageError, not a DomainError: Coordinator.tx rewrites DomainError
  // codes outside its short allowlist to VALIDATION_ERROR, and Database then
  // maps non-StorageError failures to SERVICE_UNAVAILABLE. A refusal must
  // reach the dispatcher with its own code.
  const error = new StorageError(code);
  if (node)
    (
      error as StorageError & {
        denial?: {
          role: string | null;
          name: string | null;
          enterButton?: { role: string | null; name: string | null };
        };
      }
    ).denial = {
      role: node.role ? node.role.slice(0, 120) : null,
      name: node.name ? node.name.slice(0, 200) : null,
      ...(enterButton
        ? {
            enterButton: {
              role: enterButton.role ? enterButton.role.slice(0, 120) : null,
              name: enterButton.name ? enterButton.name.slice(0, 200) : null,
            },
          }
        : {}),
    };
  return error;
}
