import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ApiKey,
  ApiKeyScope,
  Member,
  Project,
  User,
} from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { readAllPages } from '../../api/pagination.ts';
import { Section } from '../ui/Section.tsx';
import { Field } from '../ui/Field.tsx';
import { Modal } from '../ui/Modal.tsx';
import { Alert } from '../ui/Alert.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';

const staleCreateNotices = new Map<
  string,
  { message: string; tone: 'success' | 'warning' }
>();

export interface ApiKeysSectionProps {
  project: Project;
  currentUser: User | null;
  members: Member[];
  membersLoading?: boolean;
}

interface ScopeOption {
  value: ApiKeyScope;
  label: string;
  hint: string;
}

export const API_KEY_SCOPE_OPTIONS: readonly ScopeOption[] = [
  {
    value: 'runs:create',
    label: '新建会话',
    hint: '发起新的测试会话与单条问题复测',
  },
  {
    value: 'runs:read',
    label: '查看会话',
    hint: '查询会话状态、进度与消息记录',
  },
  {
    value: 'reports:read',
    label: '读报告',
    hint: '读取测试会话的结构化报告与结论',
  },
  {
    value: 'runs:cancel',
    label: '停止会话',
    hint: '取消正在排队或执行中的测试会话',
  },
  {
    value: 'findings:read',
    label: '读问题',
    hint: '列出项目问题、查看问题详情与复测记录',
  },
  {
    value: 'runs:respond',
    label: '回答提问和发消息',
    hint: '查看并回答会话中的待处理提问、向会话发消息',
  },
];

export const CODING_AGENT_PRESET_SCOPES: readonly ApiKeyScope[] = [
  'runs:create',
  'runs:read',
  'reports:read',
  'runs:cancel',
  'findings:read',
  'runs:respond',
];

const SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'runs:create': '新建会话',
  'runs:read': '查看会话',
  'reports:read': '读报告',
  'runs:cancel': '停止会话',
  'findings:read': '读问题',
  'runs:respond': '回答提问和发消息',
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(time));
}

function getKeyStatus(
  key: ApiKey,
  nowMs: number,
): {
  kind: 'revoked' | 'expired' | 'active';
  label: string;
  badgeClass: string;
} {
  if (key.revokedAt) {
    return {
      kind: 'revoked',
      label: '已吊销',
      badgeClass: 'badge-neutral',
    };
  }
  if (key.expiresAt) {
    const expMs = Date.parse(key.expiresAt);
    if (!Number.isNaN(expMs) && expMs <= nowMs) {
      return {
        kind: 'expired',
        label: '已过期',
        badgeClass: 'badge-warning',
      };
    }
  }
  return {
    kind: 'active',
    label: '有效',
    badgeClass: 'badge-success',
  };
}

function isForbiddenError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const code = (err as { code?: string })?.code;
  const message = err instanceof Error ? err.message : '';
  return (
    status === 403 ||
    code === 'FORBIDDEN' ||
    message === 'FORBIDDEN' ||
    message.startsWith('FORBIDDEN:')
  );
}

function formatApiKeyError(
  err: unknown,
  action: 'list' | 'create' | 'revoke',
): string {
  const status = (err as { status?: number })?.status;
  const code = (err as { code?: string })?.code;
  const rawMessage = err instanceof Error ? err.message.trim() : '';

  if (isForbiddenError(err)) {
    if (action === 'list') {
      return '当前账号无权查看该项目的 API 密钥（仅操作员、项目负责人或平台管理员可访问）。';
    }
    if (action === 'create') {
      return '当前账号无权创建 API 密钥（需要操作员、项目负责人或平台管理员权限，且项目需处于活跃状态）。';
    }
    return '当前账号无权吊销该密钥（仅密钥创建者、项目负责人或平台管理员可吊销）。';
  }
  if (status === 401 || code === 'UNAUTHENTICATED') {
    return '登录状态已失效，请重新登录后再试。';
  }
  if (status === 404 || code === 'NOT_FOUND') {
    return '目标项目或密钥不存在，请刷新列表后重试。';
  }
  if (status === 422 || code === 'VALIDATION_ERROR') {
    if (/[\u4e00-\u9fa5]/.test(rawMessage)) {
      return rawMessage.replace(/^VALIDATION_ERROR:\s*/i, '');
    }
    return '密钥参数校验未通过：请检查名称（1–120 字符）、权限范围及过期时间（需晚于当前时间）。';
  }
  if (
    rawMessage &&
    rawMessage !== 'FORBIDDEN' &&
    rawMessage !== 'VALIDATION_ERROR' &&
    rawMessage !== 'NOT_FOUND'
  ) {
    return rawMessage;
  }
  if (action === 'list') return '读取 API 密钥列表失败，请稍后重试。';
  if (action === 'create') return '创建 API 密钥失败，请稍后重试。';
  return '吊销 API 密钥失败，请稍后重试。';
}

async function copyPlainText(value: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to execCommand fallback (e.g. non-HTTPS origins).
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.value = '';
    textarea.remove();
  }
}

export const ApiKeysSection: React.FC<ApiKeysSectionProps> = ({
  project,
  currentUser,
  members,
  membersLoading = false,
}) => {
  const projectId = project.id;
  const isArchived = project.status !== 'active';

  const currentMember = members.find((m) => m.userId === currentUser?.id);
  const isAdmin = currentUser?.globalRole === 'admin';
  const knownReadonlyViewer =
    !membersLoading && !isAdmin && currentMember?.role === 'viewer';

  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<'success' | 'warning'>(
    'success',
  );

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<ApiKeyScope[]>([
    ...CODING_AGENT_PRESET_SCOPES,
  ]);
  const [expiresAtInput, setExpiresAtInput] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

  // One-time token modal state (in-memory React state ONLY)
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [createdKeyName, setCreatedKeyName] = useState('');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');

  // Revoke confirmation modal state
  const [revokeTarget, setRevokeTarget] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState('');

  const projectRef = useRef(projectId);
  const projectGenerationRef = useRef(0);
  if (projectRef.current !== projectId) {
    projectRef.current = projectId;
    ++projectGenerationRef.current;
  }
  const loadSeqRef = useRef(0);
  const createSeqRef = useRef(0);
  const revokeSeqRef = useRef(0);
  const copySeqRef = useRef(0);
  const isMountedRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      ++createSeqRef.current;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  const closeTokenModal = useCallback(() => {
    ++copySeqRef.current;
    clearCopyTimer();
    setCreatedToken(null);
    setCreatedKeyName('');
    setCopied(false);
    setCopyError('');
  }, [clearCopyTimer]);

  const fetchApiKeys = useCallback(async (targetProjectId: string) => {
    const seq = ++loadSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    setLoading(true);
    setLoadError('');
    setForbidden(false);
    try {
      const items = await readAllPages((query) =>
        defaultApiClient.listApiKeys(targetProjectId, query),
      );
      if (
        projectRef.current !== targetProjectId ||
        projectGenerationRef.current !== projectGeneration ||
        loadSeqRef.current !== seq
      ) {
        return;
      }
      setApiKeys(items);
    } catch (err) {
      if (
        projectRef.current !== targetProjectId ||
        projectGenerationRef.current !== projectGeneration ||
        loadSeqRef.current !== seq
      ) {
        return;
      }
      if (isForbiddenError(err)) {
        setForbidden(true);
        setApiKeys([]);
      } else {
        setLoadError(formatApiKeyError(err, 'list'));
      }
    } finally {
      if (
        projectRef.current === targetProjectId &&
        projectGenerationRef.current === projectGeneration &&
        loadSeqRef.current === seq
      ) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    ++createSeqRef.current;
    ++revokeSeqRef.current;
    setApiKeys([]);
    const staleCreateNotice = staleCreateNotices.get(projectId);
    setNotice(staleCreateNotice?.message ?? '');
    setNoticeTone(staleCreateNotice?.tone ?? 'success');
    setCreateOpen(false);
    setNameInput('');
    setSelectedScopes([...CODING_AGENT_PRESET_SCOPES]);
    setExpiresAtInput('');
    setCreating(false);
    setCreateError('');
    setRevokeTarget(null);
    setRevoking(false);
    setRevokeError('');
    closeTokenModal();

    if (knownReadonlyViewer) {
      ++loadSeqRef.current;
      setForbidden(true);
      setLoadError('');
      setLoading(false);
      return;
    }
    void fetchApiKeys(projectId);
  }, [projectId, knownReadonlyViewer, fetchApiKeys, closeTokenModal]);

  const canManageKeys =
    !isArchived && !forbidden && !knownReadonlyViewer && !membersLoading;

  const openCreateModal = () => {
    if (!canManageKeys) return;
    setNameInput('');
    setSelectedScopes(['runs:create', 'runs:read', 'reports:read']);
    setExpiresAtInput('');
    setCreateError('');
    setNotice('');
    setNoticeTone('success');
    setCreateOpen(true);
  };

  const applyCodingAgentPreset = () => {
    setSelectedScopes([...CODING_AGENT_PRESET_SCOPES]);
    setCreateError('');
  };

  const toggleScope = (scope: ApiKeyScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope)
        ? prev.filter((item) => item !== scope)
        : [...prev, scope],
    );
    setCreateError('');
  };

  const handleCreateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canManageKeys || creating) return;

    const trimmedName = nameInput.trim();
    if (!trimmedName) {
      setCreateError('请填写密钥名称。');
      return;
    }
    if (Array.from(trimmedName).length > 120) {
      setCreateError('密钥名称不能超过 120 个字符。');
      return;
    }

    const orderedScopes = API_KEY_SCOPE_OPTIONS.map((opt) => opt.value).filter(
      (scope) => selectedScopes.includes(scope),
    );
    if (orderedScopes.length === 0) {
      setCreateError('请至少勾选一项权限范围。');
      return;
    }

    let expiresAt: string | null = null;
    const rawExpires = expiresAtInput.trim();
    if (rawExpires) {
      const parsedMs = Date.parse(rawExpires);
      if (Number.isNaN(parsedMs)) {
        setCreateError('过期时间格式无效，请重新选择。');
        return;
      }
      if (parsedMs <= Date.now()) {
        setCreateError('过期时间必须晚于当前时间。');
        return;
      }
      expiresAt = new Date(parsedMs).toISOString();
    }

    const targetProjectId = projectId;
    const requestSeq = ++createSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      createSeqRef.current === requestSeq;
    setCreating(true);
    setCreateError('');
    setNotice('');
    setNoticeTone('success');
    try {
      const created = await defaultApiClient.createApiKey(targetProjectId, {
        name: trimmedName,
        scope: orderedScopes as [ApiKeyScope, ...ApiKeyScope[]],
        expiresAt,
      });
      if (!isCurrentRequest()) {
        let compensationNotice: {
          message: string;
          tone: 'success' | 'warning';
        };
        try {
          await defaultApiClient.revokeApiKey(created.key.id);
          compensationNotice = {
            message: `项目切换期间创建的 API 密钥「${created.key.name}」已自动吊销。`,
            tone: 'success',
          };
        } catch {
          compensationNotice = {
            message: `项目切换期间创建的 API 密钥「${created.key.name}」自动吊销失败，请返回原项目手动吊销该密钥。`,
            tone: 'warning',
          };
        }
        staleCreateNotices.set(targetProjectId, compensationNotice);
        if (isMountedRef.current && projectRef.current === targetProjectId) {
          setNotice(compensationNotice.message);
          setNoticeTone(compensationNotice.tone);
        }
        return;
      }
      setApiKeys((prev) => [
        created.key,
        ...prev.filter((item) => item.id !== created.key.id),
      ]);
      setCreateOpen(false);
      setNameInput('');
      setExpiresAtInput('');
      setCopied(false);
      setCopyError('');
      setCreatedKeyName(created.key.name);
      setCreatedToken(created.token);
      setNotice(`已创建 API 密钥「${created.key.name}」。`);
      setNoticeTone('success');
    } catch (err) {
      if (!isCurrentRequest()) return;
      setCreateError(formatApiKeyError(err, 'create'));
    } finally {
      if (isCurrentRequest()) {
        setCreating(false);
      }
    }
  };

  const handleCopyToken = async () => {
    if (!createdToken) return;
    const targetProjectId = projectId;
    const requestSeq = ++copySeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      copySeqRef.current === requestSeq;
    setCopyError('');
    const ok = await copyPlainText(createdToken);
    if (!isCurrentRequest()) return;
    if (ok) {
      setCopied(true);
      clearCopyTimer();
      copyTimerRef.current = setTimeout(() => {
        if (isCurrentRequest()) setCopied(false);
      }, 2500);
    } else {
      setCopyError('当前浏览器环境限制自动复制，请手动全选密钥文本框并复制。');
    }
  };

  const openRevokeModal = (key: ApiKey) => {
    if (!canManageKeys || key.revokedAt) return;
    setRevokeError('');
    setNotice('');
    setNoticeTone('success');
    setRevokeTarget(key);
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget || revoking) return;
    const targetProjectId = projectId;
    const targetKey = revokeTarget;
    const requestSeq = ++revokeSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      revokeSeqRef.current === requestSeq;
    setRevoking(true);
    setRevokeError('');
    try {
      const updated = await defaultApiClient.revokeApiKey(targetKey.id);
      if (!isCurrentRequest()) return;
      setApiKeys((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      setRevokeTarget(null);
      setNotice(`已吊销 API 密钥「${updated.name}」。`);
      setNoticeTone('success');
    } catch (err) {
      if (!isCurrentRequest()) return;
      setRevokeError(formatApiKeyError(err, 'revoke'));
    } finally {
      if (isCurrentRequest()) {
        setRevoking(false);
      }
    }
  };

  const isCodingPresetSelected = CODING_AGENT_PRESET_SCOPES.every((scope) =>
    selectedScopes.includes(scope),
  );
  const nowMs = Date.now();

  return (
    <>
      <Section
        icon="key"
        title="API 密钥管理"
        description="签发项目级访问密钥，供编码代理（MCP）或 CI 流水线安全调用接口；原始密钥仅在创建时显示一次。"
        testId="api-keys-section"
        actions={
          <>
            {!forbidden && !knownReadonlyViewer && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                data-testid="btn-reload-api-keys"
                disabled={loading || creating || revoking}
                onClick={() => void fetchApiKeys(projectId)}
              >
                <AppIcon name="refresh" size={14} />
                重新加载
              </button>
            )}
            {canManageKeys && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="btn-open-create-api-key"
                disabled={loading || creating}
                onClick={openCreateModal}
              >
                <AppIcon name="plus" size={14} />
                新建密钥
              </button>
            )}
          </>
        }
      >
        <div className="stack stack-sm">
          {isArchived && (
            <Alert tone="warning" testId="api-keys-archived-notice">
              当前项目已归档，无法新建或吊销 API
              密钥，且已签发的密钥在项目归档期间不可用于调用接口。
            </Alert>
          )}

          {notice && (
            <Alert
              tone={noticeTone}
              role={noticeTone === 'warning' ? 'alert' : 'status'}
              testId="api-keys-notice"
            >
              {notice}
            </Alert>
          )}

          {(forbidden || knownReadonlyViewer) && !loading && (
            <Alert tone="info" testId="api-keys-forbidden-notice">
              当前账号为只读成员或无权访问该项目的 API
              密钥（需要操作员、项目负责人或平台管理员权限）。
            </Alert>
          )}

          {loading && !knownReadonlyViewer && (
            <p className="muted text-sm" data-testid="api-keys-loading">
              正在读取 API 密钥…
            </p>
          )}

          {loadError && !loading && (
            <Alert
              tone="danger"
              role="alert"
              testId="api-keys-load-error"
              action={
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="btn-retry-api-keys"
                  onClick={() => void fetchApiKeys(projectId)}
                >
                  重试
                </button>
              }
            >
              {loadError}
            </Alert>
          )}

          {!loading &&
            !loadError &&
            !forbidden &&
            !knownReadonlyViewer &&
            apiKeys.length === 0 && (
              <EmptyState
                compact
                icon="key"
                title="暂无 API 密钥"
                description="尚未为当前项目创建 API 密钥。需要接入 Claude Code / Codex（MCP）或 CI 时可点击新建。"
                actionText={canManageKeys ? '新建密钥' : undefined}
                onAction={canManageKeys ? openCreateModal : undefined}
              />
            )}

          {!loading &&
            !loadError &&
            !forbidden &&
            !knownReadonlyViewer &&
            apiKeys.length > 0 && (
              <div className="table-container" data-testid="api-keys-table">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>权限范围</th>
                      <th>创建时间</th>
                      <th>过期时间</th>
                      <th>状态</th>
                      {canManageKeys && <th className="cell-actions">操作</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {apiKeys.map((key) => {
                      const status = getKeyStatus(key, nowMs);
                      return (
                        <tr
                          key={key.id}
                          data-testid={`api-key-row-${key.id}`}
                          className={
                            status.kind === 'revoked' ? 'is-archived' : ''
                          }
                        >
                          <td>
                            <div className="cell-title">{key.name}</div>
                            {key.revokedAt && (
                              <div className="cell-sub">
                                吊销于 {formatDateTime(key.revokedAt)}
                              </div>
                            )}
                          </td>
                          <td>
                            <div
                              className="row row-wrap"
                              style={{ gap: 4 }}
                              data-testid={`api-key-scopes-${key.id}`}
                            >
                              {key.scope.map((scope) => (
                                <span
                                  key={scope}
                                  className="badge badge-neutral badge-sm"
                                  title={scope}
                                >
                                  {SCOPE_LABELS[scope] ?? scope}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td className="nowrap muted text-sm">
                            {formatDateTime(key.createdAt)}
                          </td>
                          <td className="nowrap text-sm">
                            {key.expiresAt ? (
                              <span
                                className={
                                  status.kind === 'expired'
                                    ? 'text-warning'
                                    : 'muted'
                                }
                              >
                                {formatDateTime(key.expiresAt)}
                              </span>
                            ) : (
                              <span className="muted">永不过期</span>
                            )}
                          </td>
                          <td>
                            <span
                              className={`badge badge-sm ${status.badgeClass}`}
                              data-testid={`api-key-status-${key.id}`}
                            >
                              {status.label}
                            </span>
                          </td>
                          {canManageKeys && (
                            <td className="cell-actions">
                              {!key.revokedAt ? (
                                <button
                                  type="button"
                                  className="btn btn-danger-outline btn-sm"
                                  data-testid={`btn-revoke-api-key-${key.id}`}
                                  disabled={revoking}
                                  onClick={() => openRevokeModal(key)}
                                >
                                  吊销
                                </button>
                              ) : (
                                <span className="subtle text-xs">已吊销</span>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
        </div>
      </Section>

      {createOpen && (
        <Modal
          title="新建 API 密钥"
          description="创建项目级 API 密钥。密钥明文仅在创建成功后展示一次，请准备好保存位置。"
          onClose={() => {
            if (!creating) setCreateOpen(false);
          }}
          testId="create-api-key-modal"
          closeTestId="btn-close-create-api-key"
          footer={
            <>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={creating}
                onClick={() => setCreateOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                form="create-api-key-form"
                className="btn btn-primary"
                data-testid="btn-submit-create-api-key"
                disabled={creating}
              >
                {creating ? '创建中…' : '创建密钥'}
              </button>
            </>
          }
        >
          <form
            id="create-api-key-form"
            noValidate
            onSubmit={(event) => void handleCreateSubmit(event)}
          >
            {createError && (
              <Alert
                tone="danger"
                role="alert"
                className="lqa-modal-alert"
                testId="create-api-key-error"
              >
                {createError}
              </Alert>
            )}

            <Field
              label="密钥名称"
              htmlFor="api-key-name-input"
              required
              hint="建议写明用途或使用方，便于后续审计与按需吊销（1–120 个字符）。"
            >
              <input
                id="api-key-name-input"
                data-testid="api-key-name-input"
                type="text"
                className="form-input"
                autoComplete="off"
                maxLength={120}
                placeholder="例如：Claude Code 本地编码代理 / GitLab CI"
                value={nameInput}
                disabled={creating}
                onChange={(event) => {
                  setNameInput(event.target.value);
                  setCreateError('');
                }}
              />
            </Field>

            <div className="field">
              <div className="row spread row-wrap">
                <label className="field-label">
                  权限范围
                  <span className="field-required" aria-hidden="true">
                    *
                  </span>
                </label>
                <div className="row" style={{ gap: 6 }}>
                  {isCodingPresetSelected && (
                    <span className="badge badge-primary badge-sm">
                      已选齐编码代理 6 项权限
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="btn-preset-coding-agent"
                    disabled={creating}
                    onClick={applyCodingAgentPreset}
                  >
                    <AppIcon name="sparkles" size={14} />
                    给编码代理用
                  </button>
                </div>
              </div>
              <div
                className="panel stack stack-sm"
                role="group"
                aria-label="API 密钥权限范围"
                data-testid="api-key-scope-group"
              >
                {API_KEY_SCOPE_OPTIONS.map((option) => {
                  const checked = selectedScopes.includes(option.value);
                  return (
                    <label key={option.value} className="check">
                      <input
                        type="checkbox"
                        data-testid={`api-key-scope-${option.value}`}
                        checked={checked}
                        disabled={creating}
                        onChange={() => toggleScope(option.value)}
                      />
                      <span>
                        <strong>{option.label}</strong>{' '}
                        <code className="text-xs">{option.value}</code>
                        <span
                          className="muted text-xs"
                          style={{ display: 'block' }}
                        >
                          {option.hint}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <p className="field-hint">
                点击「给编码代理用」可一键勾选本地 MCP
                编码代理所需的全部权限（新建会话、查看会话、读报告、停止会话、读问题、回答提问和发消息）。
              </p>
            </div>

            <Field
              label="过期时间"
              htmlFor="api-key-expires-input"
              optional
              hint="留空表示永不过期；设置后到达指定时间将自动失效。"
            >
              <div className="row">
                <input
                  id="api-key-expires-input"
                  data-testid="api-key-expires-input"
                  type="datetime-local"
                  className="form-input"
                  value={expiresAtInput}
                  disabled={creating}
                  onChange={(event) => {
                    setExpiresAtInput(event.target.value);
                    setCreateError('');
                  }}
                />
                {expiresAtInput && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={creating}
                    onClick={() => setExpiresAtInput('')}
                  >
                    设为永不过期
                  </button>
                )}
              </div>
            </Field>
          </form>
        </Modal>
      )}

      {createdToken !== null && (
        <Modal
          title="API 密钥已生成"
          description={
            createdKeyName
              ? `密钥「${createdKeyName}」已创建成功。`
              : '密钥已创建成功。'
          }
          onClose={closeTokenModal}
          closeOnOverlay={false}
          testId="api-key-token-modal"
          closeTestId="btn-close-api-key-token-modal"
          footer={
            <button
              type="button"
              className="btn btn-primary"
              data-testid="btn-done-api-key-token"
              onClick={closeTokenModal}
            >
              我已复制并保存，关闭
            </button>
          }
        >
          <div className="stack">
            <Alert tone="warning" testId="api-key-one-time-warning">
              <strong>只显示这一次，关掉后无法再看。</strong>
              请立即复制并保存到安全位置（例如本机权限为 <code>0600</code>{' '}
              的令牌文件），切勿提交到代码仓库或发送到公开群聊。
            </Alert>

            <Field
              label="API 密钥（Bearer Token）"
              htmlFor="api-key-created-token-input"
              className="lqa-flush-field"
              hint="服务端仅存储密钥的 SHA-256 摘要，关闭此窗口后平台无法再次找回明文。"
            >
              <div className="row">
                <input
                  id="api-key-created-token-input"
                  data-testid="api-key-created-token"
                  type="text"
                  readOnly
                  className="form-input is-mono"
                  value={createdToken}
                  aria-label="新生成的 API 密钥"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <button
                  type="button"
                  className={`btn ${copied ? 'btn-primary' : 'btn-secondary'}`}
                  data-testid="btn-copy-api-key-token"
                  onClick={() => void handleCopyToken()}
                >
                  <AppIcon name={copied ? 'check' : 'copy'} size={14} />
                  {copied ? '已复制' : '复制密钥'}
                </button>
              </div>
            </Field>

            {copyError && (
              <Alert tone="info" testId="api-key-copy-fallback-hint">
                {copyError}
              </Alert>
            )}
          </div>
        </Modal>
      )}

      {revokeTarget !== null && (
        <Modal
          title="确认吊销 API 密钥"
          description="吊销操作不可撤销，请确认该密钥不再被使用。"
          onClose={() => {
            if (!revoking) {
              setRevokeTarget(null);
              setRevokeError('');
            }
          }}
          testId="revoke-api-key-modal"
          closeTestId="btn-close-revoke-api-key-modal"
          footer={
            <>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={revoking}
                onClick={() => {
                  setRevokeTarget(null);
                  setRevokeError('');
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-testid="btn-confirm-revoke-api-key"
                disabled={revoking}
                onClick={() => void handleConfirmRevoke()}
              >
                {revoking ? '吊销中…' : '确认吊销'}
              </button>
            </>
          }
        >
          <div className="stack stack-sm">
            {revokeError && (
              <Alert tone="danger" role="alert" testId="revoke-api-key-error">
                {revokeError}
              </Alert>
            )}

            <Alert tone="warning" testId="revoke-api-key-warning">
              吊销密钥「<strong>{revokeTarget.name}</strong>
              」后将立即生效且无法恢复，任何正在使用该密钥的 CI
              流水线或本地编码代理（MCP）将立即失去接口访问权限。
            </Alert>

            <dl className="kv panel">
              <dt>密钥名称</dt>
              <dd className="strong">{revokeTarget.name}</dd>
              <dt>权限范围</dt>
              <dd>
                {revokeTarget.scope
                  .map((scope) => SCOPE_LABELS[scope] ?? scope)
                  .join('、')}
              </dd>
              <dt>创建时间</dt>
              <dd>{formatDateTime(revokeTarget.createdAt)}</dd>
            </dl>
          </div>
        </Modal>
      )}
    </>
  );
};
