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
  ['submit', /^(?:(?:批量)?提交|submit\b)/i],
  ['save', /^(?:保存|save\b)/i],
  ['create', /^(?:新增|新建|创建|create\b)/i],
  [
    'delete',
    /^(?:(?:批量)?(?:删除|移除)|(?:(?:bulk|batch) )?(?:delete|remove)\b)/i,
  ],
  ['send', /^(?:发送|send\b)/i],
  [
    'update',
    /^(?:更新|作废|(?:审批|审核)(?:通过|驳回)|下达|购买|支付|付款|启用|停用|禁用|授权|重置|发布|撤销|(?:update|purchase|pay|enable|disable|authorize|reset|publish|revoke)\b)/i,
  ],
] as const;
const CONFIRM_LABEL = /^(?:确认|确定|confirm\b)[\s:,&–—-]*/i;
// These are complete local verb/object pairs, not prefixes such as 提交查询
// (which must not exempt 提交查询结果 or Submit search results).
const LOCAL_CONTROL_LABEL =
  /^(?:(?:重置|确认|确定|提交)\s*:?\s*(?:筛选|查询|搜索|选择)(?:条件)?|(?:应用|清空)筛选(?:条件)?|刷新列表|重置(?:表单|列宽|列顺序|表格布局)|(?:reset|confirm|submit)(?: |\s*:\s*)(?:(?:the|all) )?(?:filters?|query|search|selection)|reset (?:the )?form|apply (?:(?:the|all) )?filters?)$/i;
// A few established nominal titles contain an otherwise mutating verb. Match
// the whole title, optionally with a numeric badge, never just its last word.
const NAVIGATION_TITLE =
  /^(?:(?:保存|发布)(?:记录(?:列表|详情)|历史(?:记录)?)|(?:授权|发布)管理|保存的查询|列表|详情|(?:展开|收起)详情|历史(?:记录)?|管理|菜单|标签页|选项卡|(?:save|publish) history|history|details|management|menu|tabs?|records? (?:list|details))(?:\s*\d+\+?(?:\s*条)?|\s*\(\d+\+?(?:\s*条)?\))?$/i;
const PAGINATION_LABEL =
  /^(?:[‹«<←]\s*)?(?:上一页|下一页|前一页|后一页|首页|末页|第一页|最后一页|第\s*\d+\s*页|(?:next|prev(?:ious)?|first|last) page|page \d+)(?:\s*[›»>→])?$/i;
const HISTORY_NAVIGATION =
  /^(?:授权|发布|审批|审核|支付|付款)(记录|日志)(?:\s*\(\d+\+?\s*条\))?$/u;
// Common whole detail titles, not any arbitrary command ending in 明细
// (e.g. 上传工单明细 and 导入明细 are not read-only evidence for a POST).
const DETAIL_TITLE =
  /^(?:(?:采购|销售|退货)?订单|工单|商品|物料|库存|出库|入库|退货|退款|发票|费用|账单|审批)?明细(?:\s*\(\d+\+?\s*条\))?$/u;
const CHINESE_COMPOUND_VERB =
  /^(?:(?:执行|高级)?(?:查询|搜索|筛选|检索)|查看|浏览|修改)/u;
const READ_ACTION_LABELS = [
  /^(?:(?:执行|高级)?(?:查询|搜索|筛选|检索)|查看|浏览)[\p{L}\p{N}\s()&/+-]*$/u,
  /^(?:(?:(?:run|execute|advanced) )?(?:query|search|filter)|view|browse|show)(?: [\p{L}\p{N}][\p{L}\p{N}\s()&/+-]*)?$/iu,
];
// Recognize two commands joined explicitly, not arbitrary write words inside
// a read action's object. 修改 by itself can just open an editor.
const COMPOUND_ACTION_PREFIX =
  /^(?:(?:(?:执行|高级)?(?:查询|搜索|筛选|检索)|查看|浏览|校验|验证|修改)(?:并且?|然后|后)\s*|(?:query|search|filter|view|browse|validate|verify)(?:\s*&\s*| (?:and|then) ))/i;

function writeActionKind(label: string): BusinessWriteKind | null {
  const action = label.replace(CONFIRM_LABEL, '');
  return (
    WRITE_ACTION_LABELS.find(([, pattern]) => pattern.test(action))?.[0] ??
    (action !== label ? 'confirm' : null)
  );
}

// With native submission proof, a reset and a nominal history label are
// not local-only merely because of their caption.
const RESET_LABEL = /^(?:重置|reset\b)/iu;

function isLocalControlLabel(
  label: string,
  node: SnapshotNode,
  submission: boolean,
): boolean {
  if (LOCAL_CONTROL_LABEL.test(label))
    return !submission || !RESET_LABEL.test(label);
  if (
    !submission &&
    node.inputType === 'reset' &&
    /^(?:重置|reset)$/i.test(label)
  )
    return true;
  if (HISTORY_NAVIGATION.test(label))
    return !submission && isHistoryNavigation(label, node);
  if (!NAVIGATION_TITLE.test(label)) return false;
  const apparentWriteHistory =
    /记录|历史|history/i.test(label) && writeActionKind(label) !== null;
  if (
    apparentWriteHistory &&
    (submission || (node.role === 'link' && !node.hasNavigationHref))
  )
    return false;
  return true;
}

function secondWriteCommand(label: string): string | undefined {
  const bare = COMPOUND_ACTION_PREFIX.exec(label)?.[0];
  if (bare) return label.slice(bare.length);
  // Past a read verb's object, require an explicit sequence. In particular,
  // "View audit and delete history" can be viewing two things, not deleting.
  const [read, next] = label.split(/,? then /i, 2);
  if (read && next && READ_ACTION_LABELS.some((pattern) => pattern.test(read)))
    return next;
  const verb = CHINESE_COMPOUND_VERB.exec(label)?.[0];
  if (!verb) return undefined;
  const clauses = /^([\p{L}\p{N}\s()&/+-]{1,60}),?\s*(?:并且?|然后)(.+)$/u.exec(
    label.slice(verb.length),
  );
  const command = clauses?.[2]?.trimStart();
  if (!command) return undefined;
  // In 查看已审核并提交至财务的工单 the coordinated past actions
  // describe the orders. Do not discard a true command such as 提交至财务,
  // or an object that is itself qualified, as in 删除选中的工单.
  const describesResult =
    verb !== '修改' &&
    /^(?:(?:已(?:经)?|曾)(?:审核|审批|批准|确认|复核|通过)(?:成功|完成)?|(?:审批|审核)(?:通过|驳回))$/u.test(
      clauses?.[1]?.trim() ?? '',
    );
  if (
    WRITE_ACTION_LABELS.some(([, action]) => {
      const prefix = action.exec(command)?.[0];
      if (!prefix) return false;
      const tail = command.slice(prefix.length);
      return (
        /^(?:成功|完成|失败|过|后)?的/u.test(tail) ||
        (describesResult &&
          /^(?:至|到|给)[\p{L}\p{N}]{1,16}的[\p{L}\p{N}]{0,20}(?:工单|订单|记录|任务|单据|申请|表单)$/u.test(
            tail,
          ))
      );
    })
  )
    return undefined;
  return command;
}

function isHistoryNavigation(label: string, node: SnapshotNode): boolean {
  const noun = HISTORY_NAVIGATION.exec(label)?.[1];
  return (
    (noun === '记录' &&
      node.role === 'link' &&
      !node.inputType &&
      node.hasNavigationHref === true) ||
    (noun === '日志' && node.role === 'menuitem')
  );
}

function isPaginationLabel(label: string, node: SnapshotNode): boolean {
  // A direct ARIA label can disambiguate exactly the number shown, but the
  // snapshot's generic name (test ID, form name, etc.) is not that evidence.
  return (
    PAGINATION_LABEL.test(label) ||
    (/^\d+$/.test(label) && node.ariaPageNumber === label)
  );
}

const TRAILING_ACTION_PUNCTUATION = new Set('.!?:。！？…');
function normalizeActionLabel(label: string): string {
  const normalized = label
    .normalize('NFKC')
    .trim()
    .replace(/^(?:[✓✔☑💾][\uFE0E\uFE0F]?\s*){1,3}/u, '')
    .replace(/\s+/g, ' ')
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
  // Remove only trailing punctuation with a linear backwards scan. The old
  // unanchored prefix for a $-anchored run retries from every possible start
  // when punctuation appears in the middle of the caption (quadratic work).
  let end = normalized.length;
  while (end > 0 && TRAILING_ACTION_PUNCTUATION.has(normalized[end - 1]!))
    end--;
  if (end < normalized.length) {
    while (end > 0 && /\s/u.test(normalized[end - 1]!)) end--;
  }
  return normalized.slice(0, end);
}

function actionLabels(node: SnapshotNode) {
  // Read inference keeps the v6-A preferred caption. The other usable
  // captions are independent write evidence, never extra POST exemptions.
  let visible = normalizeActionLabel(node.text);
  if (!/[\p{L}\p{N}]/u.test(visible)) {
    // Value is a display caption only on a proven button-like input, not
    // a second caption when text exists or the value of an editable field.
    const caption = ['button', 'submit', 'reset'].includes(node.inputType ?? '')
      ? normalizeActionLabel(node.value ?? '')
      : '';
    visible = /[\p{L}\p{N}]/u.test(caption) ? caption : '';
  }
  const name = node.nodeId.startsWith('testid_') ? undefined : node.name;
  const preferred =
    visible || normalizeActionLabel(node.activationLabel ?? name ?? '');
  const otherLabels = [
    node.activationLabel,
    name,
    ...(node.activationLabels ?? []),
  ].map((label) => normalizeActionLabel(label ?? ''));
  return {
    labels: [...new Set([preferred, ...otherLabels].filter(Boolean))],
    preferred,
  };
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

function uniqueOwnedNode(
  owned: BrowserSnapshot,
  frameId: string,
  nodeId: string,
): SnapshotNode | null {
  const [node, duplicate] = owned.nodes.filter(
    (candidate) => candidate.nodeId === nodeId && candidate.frameId === frameId,
  );
  return node && !duplicate ? node : null;
}

function ownedOperableNode(
  owned: BrowserSnapshot,
  frameId: string,
  nodeId: string,
): SnapshotNode | null {
  const node = uniqueOwnedNode(owned, frameId, nodeId);
  return node && node.visible && node.enabled && !isHiddenInput(node)
    ? node
    : null;
}

/** The potential write and its actual activation control in the owned observation. */
export function classifyBusinessWriteTarget(
  call: ToolCall,
  owned: BrowserSnapshot | null | undefined,
): { kind: BusinessWriteKind; node: SnapshotNode } | null {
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
  let implicitPost = false;
  if (call.name === 'press') {
    // The policy also records an equivalent for native textareas, even with an
    // ARIA role override. Only single-line inputs with that hint have an
    // inputType. Enter in a textarea inserts a newline instead.
    if (!node.inputType && (node.role === 'textarea' || node.enterButtonNodeId))
      return null;
    const nativeFormAction = node.nativeFormAction;
    const inputType = node.inputType ?? '';
    if (
      SINGLE_LINE_INPUT_TYPES.has(inputType) ||
      ((nativeFormAction === 'implicit_post_form' ||
        nativeFormAction === 'implicit_post_button') &&
        /^(?:date|month|week|time|datetime-local)$/.test(inputType))
    ) {
      if (
        nativeFormAction === 'implicit_post_form' &&
        !node.nativeImplicitSubmitNodeId
      )
        // No submitter: Enter on this field submits the form itself. This
        // proof contains no field label, value or form URL.
        return { kind: 'submit', node };
      // The keyboard policy may record a nearby guess, or choose a different
      // control than the native default. Use only the latter for the ledger.
      if (!node.nativeImplicitSubmitNodeId) return null;
      implicitPost = nativeFormAction === 'implicit_post_button';
      const resolve = implicitPost ? uniqueOwnedNode : ownedOperableNode;
      node = resolve(owned, node.frameId, node.nativeImplicitSubmitNodeId);
      if (
        !node ||
        isHiddenInput(node) ||
        (node.inputType !== 'submit' && node.inputType !== 'image')
      )
        return null;
    } else if (
      node.isDangerousMutation !== true &&
      node.role !== 'menuitem' &&
      !isButtonLikeNode(node)
    )
      return null;
  }

  const kind = businessWriteKind(
    node,
    implicitPost || node.isDangerousMutation === true,
  );
  return kind ? { kind, node } : null;
}

export function classifyBusinessWrite(
  call: ToolCall,
  owned: BrowserSnapshot | null | undefined,
): BusinessWriteKind | null {
  return classifyBusinessWriteTarget(call, owned)?.kind ?? null;
}

function businessWriteKind(
  node: SnapshotNode,
  nativePost: boolean,
): BusinessWriteKind | null {
  // The field receiving Enter may be sensitive. Only the resolved activation
  // control supplies classification evidence; never classify a private control
  // by its own label or value. The caller still applies the original policy.
  if (isSensitiveInput(node)) return null;

  const submission = nativePost || node.formActionEvidence !== undefined;
  // A native action hint is submitter evidence, independent of the ARIA
  // role. For label-only inference keep the semantic whitelist.
  if (
    !submission &&
    node.role !== 'button' &&
    node.role !== 'link' &&
    node.role !== 'menuitem' &&
    !(node.role === node.inputType && hasNativeButtonType(node))
  )
    return null;

  const { labels, preferred } = actionLabels(node);
  const isLocal = (label: string) =>
    isLocalControlLabel(label, node, submission) ||
    isPaginationLabel(label, node);
  for (const label of labels) {
    if (isLocal(label)) continue;
    const kind = writeActionKind(label);
    if (kind) return kind;
    const second = secondWriteCommand(label);
    if (second && !isLocal(second)) {
      const compoundKind = writeActionKind(second);
      if (compoundKind) return compoundKind;
    }
  }
  if (node.formActionEvidence === 'write') return 'submit';
  // A known query can still use POST. Only its primary caption (or verified
  // pager evidence) can exempt it once all independent write cues are checked.
  if (
    isLocal(preferred) ||
    DETAIL_TITLE.test(preferred) ||
    READ_ACTION_LABELS.some((pattern) => pattern.test(preferred))
  )
    return null;
  // A dialog method only describes native submission; it does not prevent an
  // application handler from writing. An explicit 确定 was handled above.
  return nativePost ? 'submit' : null;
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
  sourcePageId?: string,
): StorageError {
  // A StorageError, not a DomainError: Coordinator.tx rewrites DomainError
  // codes outside its short allowlist to VALIDATION_ERROR, and Database then
  // maps non-StorageError failures to SERVICE_UNAVAILABLE. A refusal must
  // reach the dispatcher with its own code.
  const error = new StorageError(code);
  if (node || sourcePageId)
    (
      error as StorageError & {
        denial?: {
          role: string | null;
          name: string | null;
          enterButton?: { role: string | null; name: string | null };
          sourcePageId?: string;
        };
      }
    ).denial = {
      role: node?.role ? node.role.slice(0, 120) : null,
      name: node?.name ? node.name.slice(0, 200) : null,
      ...(enterButton
        ? {
            enterButton: {
              role: enterButton.role ? enterButton.role.slice(0, 120) : null,
              name: enterButton.name ? enterButton.name.slice(0, 200) : null,
            },
          }
        : {}),
      ...(sourcePageId ? { sourcePageId: sourcePageId.slice(0, 64) } : {}),
    };
  return error;
}
