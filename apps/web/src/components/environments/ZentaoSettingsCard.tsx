import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ZentaoCheck,
  ZentaoSettings,
  ZentaoSettingsUpdate,
} from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { Section } from '../ui/Section.tsx';
import { Field } from '../ui/Field.tsx';
import { Alert } from '../ui/Alert.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';

export interface ZentaoSettingsCardProps {
  projectId: string;
  canEdit: boolean;
  permissionsLoading?: boolean;
}

function isValidZentaoBaseUrl(value: string): boolean {
  if (
    !/^https?:\/\/[^/?#\s]+(?:\/[^?#\s]*)?$/i.test(value) ||
    value.includes('\\')
  ) {
    return false;
  }
  const authority = value.slice(value.indexOf('://') + 3).split('/')[0];
  if (authority.includes('@') || authority.endsWith(':')) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0 &&
      parsed.username.length === 0 &&
      parsed.password.length === 0 &&
      !value.includes('?') &&
      !value.includes('#')
    );
  } catch {
    return false;
  }
}

export const ZentaoSettingsCard: React.FC<ZentaoSettingsCardProps> = ({
  projectId,
  canEdit,
  permissionsLoading = false,
}) => {
  const [settings, setSettings] = useState<ZentaoSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Editable form state (password is write-only and NEVER populated from server)
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [productId, setProductId] = useState('');
  const [moduleId, setModuleId] = useState('');
  const [openedBuild, setOpenedBuild] = useState('trunk');
  const [developerAccount, setDeveloperAccount] = useState('');
  const [productOwnerAccount, setProductOwnerAccount] = useState('');

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [versionConflict, setVersionConflict] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState('');

  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<ZentaoCheck | null>(null);

  const projectRef = useRef(projectId);
  const projectGenerationRef = useRef(0);
  if (projectRef.current !== projectId) {
    projectRef.current = projectId;
    ++projectGenerationRef.current;
  }
  const loadSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const checkSeqRef = useRef(0);

  const applySettingsToForm = useCallback((next: ZentaoSettings) => {
    setSettings(next);
    setEnabled(next.enabled);
    setBaseUrl(next.baseUrl ?? '');
    setAccount(next.account ?? '');
    setPassword('');
    setProductId(next.productId !== null ? String(next.productId) : '');
    setModuleId(next.moduleId !== null ? String(next.moduleId) : '');
    setOpenedBuild(next.openedBuild || 'trunk');
    setDeveloperAccount(next.developerAccount ?? '');
    setProductOwnerAccount(next.productOwnerAccount ?? '');
  }, []);

  const fetchSettings = useCallback(
    async (targetProjectId: string) => {
      const seq = ++loadSeqRef.current;
      const projectGeneration = projectGenerationRef.current;
      setLoading(true);
      setLoadError('');
      setSaveError('');
      setVersionConflict(false);
      setSaveSuccess('');
      setCheckResult(null);
      try {
        const data = await defaultApiClient.getZentaoSettings(targetProjectId);
        if (
          projectRef.current !== targetProjectId ||
          projectGenerationRef.current !== projectGeneration ||
          loadSeqRef.current !== seq
        )
          return;
        applySettingsToForm(data);
      } catch (err) {
        if (
          projectRef.current !== targetProjectId ||
          projectGenerationRef.current !== projectGeneration ||
          loadSeqRef.current !== seq
        )
          return;
        setLoadError(
          err instanceof Error
            ? err.message
            : '读取禅道配置失败，请检查权限或稍后重试。',
        );
      } finally {
        if (
          projectRef.current === targetProjectId &&
          projectGenerationRef.current === projectGeneration &&
          loadSeqRef.current === seq
        )
          setLoading(false);
      }
    },
    [applySettingsToForm],
  );

  useEffect(() => {
    ++saveSeqRef.current;
    ++checkSeqRef.current;
    setSettings(null);
    setSaving(false);
    setChecking(false);
    setPassword('');
    void fetchSettings(projectId);
  }, [projectId, fetchSettings]);

  const credentialsChanged = Boolean(
    settings &&
    (baseUrl.trim() !== (settings.baseUrl ?? '') ||
      account.trim() !== (settings.account ?? '')),
  );

  const isDirty = Boolean(
    settings &&
    (enabled !== settings.enabled ||
      baseUrl.trim() !== (settings.baseUrl ?? '') ||
      account.trim() !== (settings.account ?? '') ||
      password.length > 0 ||
      productId.trim() !==
        (settings.productId !== null ? String(settings.productId) : '') ||
      moduleId.trim() !==
        (settings.moduleId !== null ? String(settings.moduleId) : '') ||
      (openedBuild.trim() || 'trunk') !== (settings.openedBuild || 'trunk') ||
      developerAccount.trim() !== (settings.developerAccount ?? '') ||
      productOwnerAccount.trim() !== (settings.productOwnerAccount ?? '')),
  );

  const buildUpdatePayload = (
    current: ZentaoSettings,
  ): { payload?: ZentaoSettingsUpdate; error?: string } => {
    const trimmedBaseUrl = baseUrl.trim();
    if (trimmedBaseUrl && !isValidZentaoBaseUrl(trimmedBaseUrl)) {
      return {
        error:
          '禅道地址仅支持 http(s)://host[:port][/path]，且不能包含账号密码、查询参数或片段。',
      };
    }

    const trimmedAccount = account.trim();
    const credentialsChanged =
      trimmedBaseUrl !== (current.baseUrl ?? '') ||
      trimmedAccount !== (current.account ?? '');
    if (credentialsChanged && password.length === 0) {
      return { error: '改了地址或账号需要重新填写密码' };
    }

    const trimmedProductId = productId.trim();
    let parsedProductId: number | undefined;
    if (trimmedProductId !== '') {
      const num = Number(trimmedProductId);
      if (
        !/^\d+$/.test(trimmedProductId) ||
        !Number.isSafeInteger(num) ||
        num < 1
      ) {
        return { error: '产品 ID 必须为正整数。' };
      }
      parsedProductId = num;
    }

    const trimmedModuleId = moduleId.trim();
    let parsedModuleId: number | null = null;
    if (trimmedModuleId !== '') {
      const num = Number(trimmedModuleId);
      if (
        !/^\d+$/.test(trimmedModuleId) ||
        !Number.isSafeInteger(num) ||
        num < 0
      ) {
        return { error: '模块 ID 必须为非负整数（留空表示不指定）。' };
      }
      parsedModuleId = num;
    }

    if (
      enabled &&
      (!trimmedBaseUrl || !trimmedAccount || parsedProductId === undefined)
    ) {
      return { error: '启用禅道需要填齐地址、账号、密码和产品 ID。' };
    }
    if (enabled && !current.hasPassword && password.length === 0) {
      return { error: '启用禅道需要填齐地址、账号、密码和产品 ID。' };
    }

    const normalizedOpenedBuild = openedBuild.trim() || 'trunk';
    const normalizedDeveloper = developerAccount.trim();
    const normalizedProductOwner = productOwnerAccount.trim();

    const payload: ZentaoSettingsUpdate = {
      expectedVersion: current.version,
      enabled,
      moduleId: parsedModuleId,
      openedBuild: normalizedOpenedBuild,
      developerAccount: normalizedDeveloper ? normalizedDeveloper : null,
      productOwnerAccount: normalizedProductOwner
        ? normalizedProductOwner
        : null,
    };

    if (trimmedBaseUrl) {
      payload.baseUrl = trimmedBaseUrl;
    }
    if (trimmedAccount) {
      payload.account = trimmedAccount;
    }
    if (password.length > 0) {
      payload.password = password;
    }
    if (parsedProductId !== undefined) {
      payload.productId = parsedProductId;
    }

    return { payload };
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!settings || saving) return;
    const targetProjectId = projectId;
    const requestSeq = ++saveSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      saveSeqRef.current === requestSeq;

    setSaveError('');
    setVersionConflict(false);
    setSaveSuccess('');

    const { payload, error } = buildUpdatePayload(settings);
    if (error || !payload) {
      setSaveError(error ?? '表单填写有误，请检查后重试。');
      return;
    }

    setSaving(true);
    try {
      const updated = await defaultApiClient.updateZentaoSettings(
        targetProjectId,
        payload,
      );
      if (!isCurrentRequest()) return;
      applySettingsToForm(updated);
      setSaveSuccess('禅道配置已保存。');
    } catch (err) {
      if (!isCurrentRequest()) return;
      const status = (err as { status?: number })?.status;
      const code = (err as { code?: string })?.code;
      const rawMessage = err instanceof Error ? err.message : '';

      if (
        status === 409 ||
        code === 'VERSION_CONFLICT' ||
        rawMessage.includes('版本冲突')
      ) {
        setVersionConflict(true);
        setSaveError(
          '禅道配置已被其他人修改（版本冲突），请先刷新最新配置后再重试保存。',
        );
      } else if (status === 403 || code === 'FORBIDDEN') {
        setSaveError('仅项目所有者可修改禅道配置');
      } else if (status === 401 || code === 'UNAUTHENTICATED') {
        setSaveError('登录状态已失效，请重新登录后再试。');
      } else {
        setSaveError(rawMessage || '保存禅道配置失败，请稍后重试。');
      }
    } finally {
      if (isCurrentRequest()) setSaving(false);
    }
  };

  const handleCheck = async () => {
    if (checking || saving) return;
    const targetProjectId = projectId;
    const requestSeq = ++checkSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      checkSeqRef.current === requestSeq;
    setChecking(true);
    setCheckResult(null);
    try {
      const res = await defaultApiClient.checkZentao(targetProjectId);
      if (!isCurrentRequest()) return;
      setCheckResult(res);
    } catch (err) {
      if (!isCurrentRequest()) return;
      const status = (err as { status?: number })?.status;
      const code = (err as { code?: string })?.code;
      const message =
        status === 403 || code === 'FORBIDDEN'
          ? '当前账号无权测试禅道连接。'
          : err instanceof Error
            ? err.message
            : '测试连接失败，请稍后重试。';
      setCheckResult({
        ok: false,
        account: null,
        productName: null,
        message,
      });
    } finally {
      if (isCurrentRequest()) setChecking(false);
    }
  };

  const isBusyLoading = loading || permissionsLoading;

  return (
    <Section
      icon="bug"
      testId="zentao-settings-card"
      title={
        <>
          <span>缺陷跟踪：禅道</span>
          {settings && !isBusyLoading && (
            <span
              className={`badge badge-sm ${
                settings.enabled ? 'badge-success' : 'badge-neutral'
              }`}
              data-testid="zentao-status-badge"
            >
              {settings.enabled ? '已启用' : '未启用'}
            </span>
          )}
        </>
      }
      description="配置项目级禅道连接与默认指派规则，支持将发现的问题提交为禅道 Bug 并同步状态。"
      actions={
        settings && !isBusyLoading && settings.version > 0 ? (
          <span className="muted text-xs">v{settings.version}</span>
        ) : undefined
      }
    >
      {isBusyLoading ? (
        <p className="muted text-sm" data-testid="zentao-settings-loading">
          正在加载禅道配置…
        </p>
      ) : loadError || !settings ? (
        <Alert
          tone="danger"
          role="alert"
          testId="zentao-load-error"
          action={
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="btn-retry-load-zentao"
              onClick={() => void fetchSettings(projectId)}
            >
              重试
            </button>
          }
        >
          {loadError || '读取禅道配置失败'}
        </Alert>
      ) : !canEdit ? (
        <div className="stack stack-sm" data-testid="zentao-readonly-view">
          <dl className="lqa-env-facts" style={{ marginTop: 0 }}>
            <div>
              <dt>禅道地址</dt>
              <dd>
                {settings.baseUrl ? (
                  <a
                    className="lqa-env-url"
                    href={settings.baseUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {settings.baseUrl}
                  </a>
                ) : (
                  <span className="subtle">未配置</span>
                )}
              </dd>
            </div>
            <div>
              <dt>启用状态</dt>
              <dd>{settings.enabled ? '已启用' : '未启用'}</dd>
            </div>
            <div>
              <dt>账号</dt>
              <dd>
                {settings.account || <span className="subtle">未配置</span>}
              </dd>
            </div>
            <div>
              <dt>密码状态</dt>
              <dd>
                {settings.hasPassword ? (
                  <span className="badge badge-neutral badge-sm">已保存</span>
                ) : (
                  <span className="subtle">未配置</span>
                )}
              </dd>
            </div>
            <div>
              <dt>产品 ID</dt>
              <dd>
                {settings.productId !== null ? (
                  settings.productId
                ) : (
                  <span className="subtle">未配置</span>
                )}
              </dd>
            </div>
            <div>
              <dt>模块 ID</dt>
              <dd>
                {settings.moduleId !== null ? (
                  settings.moduleId
                ) : (
                  <span className="subtle">未指定</span>
                )}
              </dd>
            </div>
            <div>
              <dt>影响版本</dt>
              <dd>{settings.openedBuild || 'trunk'}</dd>
            </div>
            <div>
              <dt>默认开发负责人账号</dt>
              <dd>
                {settings.developerAccount || (
                  <span className="subtle">未指定</span>
                )}
              </dd>
            </div>
            <div>
              <dt>默认产品负责人账号</dt>
              <dd>
                {settings.productOwnerAccount || (
                  <span className="subtle">未指定</span>
                )}
              </dd>
            </div>
          </dl>
          <p className="muted text-xs" data-testid="zentao-readonly-hint">
            仅项目所有者可修改禅道配置。
          </p>
        </div>
      ) : (
        <form
          noValidate
          className="stack"
          data-testid="zentao-settings-form"
          onSubmit={(event) => void handleSave(event)}
        >
          <div className="panel">
            <label className="check" htmlFor="zentao-enabled">
              <input
                id="zentao-enabled"
                data-testid="zentao-enabled"
                type="checkbox"
                checked={enabled}
                disabled={saving}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              <span>
                <strong>启用禅道缺陷跟踪</strong>
                <span className="muted text-xs" style={{ marginLeft: 8 }}>
                  启用后可在问题详情页一键提到禅道，并在问题列表同步禅道状态
                </span>
              </span>
            </label>
          </div>

          <div className="lqa-model-form-grid">
            <Field
              label="禅道地址"
              htmlFor="zentao-base-url"
              required={enabled}
              className="is-wide"
              hint="填写禅道根地址，例如 http://zentao.example.com/zentao"
            >
              <input
                id="zentao-base-url"
                data-testid="zentao-base-url"
                type="url"
                className="form-input"
                placeholder="http://zentao.example.com/zentao"
                maxLength={8192}
                value={baseUrl}
                disabled={saving}
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                  setSaveError('');
                  setVersionConflict(false);
                  setSaveSuccess('');
                }}
              />
            </Field>

            <Field label="账号" htmlFor="zentao-account" required={enabled}>
              <input
                id="zentao-account"
                data-testid="zentao-account"
                type="text"
                autoComplete="off"
                className="form-input"
                placeholder="用于调用禅道 API 的登录账号"
                maxLength={120}
                value={account}
                disabled={saving}
                onChange={(event) => {
                  setAccount(event.target.value);
                  setSaveError('');
                  setVersionConflict(false);
                  setSaveSuccess('');
                }}
              />
            </Field>

            <Field
              label="密码"
              htmlFor="zentao-password"
              required={
                credentialsChanged || (enabled && !settings.hasPassword)
              }
              hint={
                credentialsChanged
                  ? '改了地址或账号需要重新填写密码'
                  : settings.hasPassword
                    ? '密码已加密保存，不会回显；仅在更换密码时填写。'
                    : '密码仅支持写入并加密保存，界面不会回显。'
              }
            >
              <input
                id="zentao-password"
                data-testid="zentao-password"
                type="password"
                autoComplete="new-password"
                className="form-input"
                placeholder={
                  settings.hasPassword
                    ? '已保存，留空不修改'
                    : '输入禅道登录密码'
                }
                maxLength={200}
                value={password}
                disabled={saving}
                onChange={(event) => {
                  setPassword(event.target.value);
                  setSaveError('');
                  setVersionConflict(false);
                  setSaveSuccess('');
                }}
              />
            </Field>

            <Field
              label="产品 ID"
              htmlFor="zentao-product-id"
              required={enabled}
            >
              <input
                id="zentao-product-id"
                data-testid="zentao-product-id"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                className="form-input"
                placeholder="例如：1"
                value={productId}
                disabled={saving}
                onChange={(event) => setProductId(event.target.value)}
              />
            </Field>

            <Field label="模块 ID" htmlFor="zentao-module-id" optional>
              <input
                id="zentao-module-id"
                data-testid="zentao-module-id"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                className="form-input"
                placeholder="留空表示不指定模块"
                value={moduleId}
                disabled={saving}
                onChange={(event) => setModuleId(event.target.value)}
              />
            </Field>

            <Field
              label="影响版本"
              htmlFor="zentao-opened-build"
              hint="默认 trunk，留空保存时自动使用 trunk。"
            >
              <input
                id="zentao-opened-build"
                data-testid="zentao-opened-build"
                type="text"
                className="form-input"
                placeholder="trunk"
                maxLength={120}
                value={openedBuild}
                disabled={saving}
                onChange={(event) => setOpenedBuild(event.target.value)}
              />
            </Field>

            <Field
              label="默认开发负责人账号"
              htmlFor="zentao-developer-account"
              optional
              hint="判定为代码缺陷时默认指派的禅道账号。"
            >
              <input
                id="zentao-developer-account"
                data-testid="zentao-developer-account"
                type="text"
                autoComplete="off"
                className="form-input"
                placeholder="例如：dev_zhang"
                maxLength={120}
                value={developerAccount}
                disabled={saving}
                onChange={(event) => setDeveloperAccount(event.target.value)}
              />
            </Field>

            <Field
              label="默认产品负责人账号"
              htmlFor="zentao-product-owner-account"
              optional
              hint="需转产品确认时默认指派的禅道账号。"
            >
              <input
                id="zentao-product-owner-account"
                data-testid="zentao-product-owner-account"
                type="text"
                autoComplete="off"
                className="form-input"
                placeholder="例如：pm_li"
                maxLength={120}
                value={productOwnerAccount}
                disabled={saving}
                onChange={(event) => setProductOwnerAccount(event.target.value)}
              />
            </Field>
          </div>

          {saveError && (
            <Alert
              tone={versionConflict ? 'warning' : 'danger'}
              role="alert"
              testId={
                versionConflict
                  ? 'zentao-version-conflict'
                  : 'zentao-save-error'
              }
              action={
                versionConflict ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="btn-reload-zentao"
                    disabled={loading || saving}
                    onClick={() => void fetchSettings(projectId)}
                  >
                    <AppIcon name="refresh" size={14} />
                    刷新最新配置
                  </button>
                ) : undefined
              }
            >
              {saveError}
            </Alert>
          )}

          {saveSuccess && (
            <Alert tone="success" role="status" testId="zentao-save-success">
              {saveSuccess}
            </Alert>
          )}

          {checkResult && (
            <Alert
              tone={checkResult.ok ? 'success' : 'danger'}
              role={checkResult.ok ? 'status' : 'alert'}
              testId="zentao-check-result"
            >
              <div>{checkResult.message}</div>
              {isDirty && (
                <div className="muted text-xs" style={{ marginTop: 4 }}>
                  提示：测试连接使用的是已保存的配置；若刚修改了上方字段，请先点击「保存」再测试连接。
                </div>
              )}
            </Alert>
          )}

          <div className="card-footer" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="btn-check-zentao"
              disabled={checking || saving}
              onClick={() => void handleCheck()}
            >
              <AppIcon name="bolt" size={15} />
              {checking ? '测试中…' : '测试连接'}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="btn-save-zentao"
              disabled={saving || checking}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      )}
    </Section>
  );
};
