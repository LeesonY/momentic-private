import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  NotificationSettings,
  NotificationSettingsUpdate,
  NotificationTestResult,
} from '@localqa/contracts';
import { defaultApiClient } from '../../api/index.ts';
import { Section } from '../ui/Section.tsx';
import { Field } from '../ui/Field.tsx';
import { Alert } from '../ui/Alert.tsx';
import { AppIcon } from '../ui/AppIcon.tsx';

export interface NotificationSettingsCardProps {
  projectId: string;
  canEdit: boolean;
  permissionsLoading?: boolean;
}

type ChannelOption = '' | 'wecom' | 'dingtalk' | 'feishu';

const CHANNEL_LABELS: Record<'wecom' | 'dingtalk' | 'feishu', string> = {
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
};

function extractErrorInfo(err: unknown): {
  status?: number;
  code?: string;
  message: string;
} {
  const status = (err as { status?: number })?.status;
  const code = (err as { code?: string })?.code;
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown })?.message === 'string'
        ? (err as { message: string }).message
        : '';
  return { status, code, message };
}

export const NotificationSettingsCard: React.FC<
  NotificationSettingsCardProps
> = ({ projectId, canEdit, permissionsLoading = false }) => {
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Editable form state (webhookUrl & secret are write-only and NEVER echoed from server)
  const [enabled, setEnabled] = useState(false);
  const [channel, setChannel] = useState<ChannelOption>('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [notifyFinished, setNotifyFinished] = useState(true);
  const [notifyQuestions, setNotifyQuestions] = useState(true);

  const [saving, setSaving] = useState(false);
  const [clearingSecret, setClearingSecret] = useState(false);
  const [clearingWebhook, setClearingWebhook] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [versionConflict, setVersionConflict] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState('');

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<NotificationTestResult | null>(
    null,
  );

  const projectRef = useRef(projectId);
  const projectGenerationRef = useRef(0);
  if (projectRef.current !== projectId) {
    projectRef.current = projectId;
    ++projectGenerationRef.current;
  }
  const loadSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const clearSecretSeqRef = useRef(0);
  const clearWebhookSeqRef = useRef(0);
  const testSeqRef = useRef(0);

  const applySettingsToForm = useCallback((next: NotificationSettings) => {
    setSettings(next);
    setEnabled(next.enabled);
    setChannel(next.channel ?? '');
    setWebhookUrl('');
    setSecret('');
    setNotifyFinished(next.notifyFinished);
    setNotifyQuestions(next.notifyQuestions);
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
      setTestResult(null);
      try {
        const data =
          await defaultApiClient.getNotificationSettings(targetProjectId);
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
        const { message } = extractErrorInfo(err);
        setLoadError(message || '读取会话提醒配置失败，请检查权限或稍后重试。');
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
    ++clearSecretSeqRef.current;
    ++clearWebhookSeqRef.current;
    ++testSeqRef.current;
    setSettings(null);
    setSaving(false);
    setClearingSecret(false);
    setClearingWebhook(false);
    setTesting(false);
    setWebhookUrl('');
    setSecret('');
    void fetchSettings(projectId);
  }, [projectId, fetchSettings]);

  const isDirty = Boolean(
    settings &&
    (enabled !== settings.enabled ||
      channel !== (settings.channel ?? '') ||
      webhookUrl.trim().length > 0 ||
      secret.length > 0 ||
      notifyFinished !== settings.notifyFinished ||
      notifyQuestions !== settings.notifyQuestions),
  );

  const applySaveException = (err: unknown, fallbackMessage: string) => {
    const { status, code, message } = extractErrorInfo(err);
    if (
      status === 409 ||
      code === 'VERSION_CONFLICT' ||
      message.includes('版本冲突')
    ) {
      setVersionConflict(true);
      setSaveError(
        '会话提醒配置已被其他人修改（版本冲突），请先刷新最新配置后再重试保存。',
      );
    } else if (status === 403 || code === 'FORBIDDEN') {
      setSaveError('仅项目所有者可修改会话提醒配置');
    } else if (status === 401 || code === 'UNAUTHENTICATED') {
      setSaveError('登录状态已失效，请重新登录后再试。');
    } else {
      setSaveError(message || fallbackMessage);
    }
  };

  const buildUpdatePayload = (
    current: NotificationSettings,
  ): { payload?: NotificationSettingsUpdate; error?: string } => {
    if (secret.length > 0 && secret.trim().length === 0) {
      return {
        error: '加签密钥不能为空白字符；如需清除已保存密钥请点击「清除」。',
      };
    }

    const payload: NotificationSettingsUpdate = {
      expectedVersion: current.version,
      enabled,
      notifyFinished,
      notifyQuestions,
    };

    if (channel === 'wecom' || channel === 'dingtalk' || channel === 'feishu') {
      payload.channel = channel;
    }

    const trimmedWebhook = webhookUrl.trim();
    if (trimmedWebhook.length > 0) {
      if (!payload.channel) {
        return { error: '请先选择渠道，再填写机器人地址。' };
      }
      let parsed: URL | null = null;
      try {
        parsed = new URL(trimmedWebhook);
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.protocol !== 'https:') {
        return {
          error: '机器人地址格式不对，应为 https:// 开头的完整 Webhook 地址。',
        };
      }
      payload.webhookUrl = trimmedWebhook;
    }

    const trimmedSecret = secret.trim();
    if (trimmedSecret.length > 0) {
      payload.secret = trimmedSecret;
    }

    return { payload };
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!settings || saving || clearingSecret || clearingWebhook || testing)
      return;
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
      const updated = await defaultApiClient.updateNotificationSettings(
        targetProjectId,
        payload,
      );
      if (!isCurrentRequest()) return;
      applySettingsToForm(updated);
      setSaveSuccess('会话提醒配置已保存。');
    } catch (err) {
      if (!isCurrentRequest()) return;
      setWebhookUrl('');
      setSecret('');
      applySaveException(err, '保存会话提醒配置失败，请稍后重试。');
    } finally {
      if (isCurrentRequest()) setSaving(false);
    }
  };

  const handleClearWebhook = async () => {
    if (!settings || saving || clearingSecret || clearingWebhook || testing)
      return;
    setSaveError('');
    setVersionConflict(false);
    setSaveSuccess('');

    if (!settings.hasWebhook) {
      setWebhookUrl('');
      return;
    }

    const targetProjectId = projectId;
    const requestSeq = ++clearWebhookSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      clearWebhookSeqRef.current === requestSeq;
    setClearingWebhook(true);
    try {
      // Without a robot there is nothing to remind through: turn it off too.
      const updated = await defaultApiClient.updateNotificationSettings(
        targetProjectId,
        {
          expectedVersion: settings.version,
          clearWebhook: true,
          enabled: false,
        },
      );
      if (!isCurrentRequest()) return;
      applySettingsToForm(updated);
      setSaveSuccess('已清除机器人地址和加签密钥，会话提醒已停用。');
    } catch (err) {
      if (!isCurrentRequest()) return;
      applySaveException(err, '清除机器人地址失败，请稍后重试。');
    } finally {
      if (isCurrentRequest()) setClearingWebhook(false);
    }
  };

  const handleClearSecret = async () => {
    if (!settings || saving || clearingSecret || clearingWebhook || testing)
      return;
    setSaveError('');
    setVersionConflict(false);
    setSaveSuccess('');

    if (!settings.hasSecret) {
      setSecret('');
      return;
    }

    const targetProjectId = projectId;
    const requestSeq = ++clearSecretSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      clearSecretSeqRef.current === requestSeq;
    setClearingSecret(true);
    try {
      const updated = await defaultApiClient.updateNotificationSettings(
        targetProjectId,
        {
          expectedVersion: settings.version,
          secret: '',
        },
      );
      if (!isCurrentRequest()) return;
      setSettings(updated);
      setSecret('');
      setSaveSuccess('已清除加签密钥。');
    } catch (err) {
      if (!isCurrentRequest()) return;
      setSecret('');
      applySaveException(err, '清除加签密钥失败，请稍后重试。');
    } finally {
      if (isCurrentRequest()) setClearingSecret(false);
    }
  };

  const handleTest = async () => {
    if (testing || saving || clearingSecret || clearingWebhook) return;
    const targetProjectId = projectId;
    const requestSeq = ++testSeqRef.current;
    const projectGeneration = projectGenerationRef.current;
    const isCurrentRequest = () =>
      projectRef.current === targetProjectId &&
      projectGenerationRef.current === projectGeneration &&
      testSeqRef.current === requestSeq;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await defaultApiClient.testNotification(targetProjectId);
      if (!isCurrentRequest()) return;
      setTestResult(res);
    } catch (err) {
      if (!isCurrentRequest()) return;
      const { status, code, message } = extractErrorInfo(err);
      setTestResult({
        ok: false,
        message:
          status === 403 || code === 'FORBIDDEN'
            ? '仅项目所有者可修改会话提醒配置'
            : message || '发送测试消息失败，请稍后重试。',
      });
    } finally {
      if (isCurrentRequest()) setTesting(false);
    }
  };

  const isBusyLoading = loading || permissionsLoading;
  const isFormBusy = saving || clearingSecret || clearingWebhook || testing;

  const renderTriggerSummary = (current: NotificationSettings) => {
    const items: string[] = [];
    if (current.notifyFinished) items.push('会话完成时提醒');
    if (current.notifyQuestions) items.push('主 AI 提问时提醒');
    return items.length > 0 ? (
      items.join('、')
    ) : (
      <span className="subtle">未勾选</span>
    );
  };

  return (
    <Section
      icon="send"
      testId="notification-settings-card"
      title={
        <>
          <span>会话提醒（群机器人）</span>
          {settings && !isBusyLoading && (
            <span
              className={`badge badge-sm ${
                settings.enabled ? 'badge-success' : 'badge-neutral'
              }`}
              data-testid="notification-status-badge"
            >
              {settings.enabled ? '已启用' : '未启用'}
            </span>
          )}
        </>
      }
      description="配置企业微信、钉钉或飞书群自定义机器人，在会话完成或主 AI 有待回答提问时推送提醒。"
      actions={
        settings && !isBusyLoading && settings.version > 0 ? (
          <span className="muted text-xs">v{settings.version}</span>
        ) : undefined
      }
    >
      {isBusyLoading ? (
        <p
          className="muted text-sm"
          data-testid="notification-settings-loading"
        >
          正在加载会话提醒配置…
        </p>
      ) : loadError || !settings ? (
        <Alert
          tone="danger"
          role="alert"
          testId="notification-load-error"
          action={
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="btn-retry-load-notification"
              onClick={() => void fetchSettings(projectId)}
            >
              重试
            </button>
          }
        >
          {loadError || '读取会话提醒配置失败'}
        </Alert>
      ) : !canEdit ? (
        <div
          className="stack stack-sm"
          data-testid="notification-readonly-view"
        >
          <dl className="lqa-env-facts" style={{ marginTop: 0 }}>
            <div>
              <dt>启用状态</dt>
              <dd>{settings.enabled ? '已启用' : '未启用'}</dd>
            </div>
            <div>
              <dt>渠道</dt>
              <dd>
                {settings.channel ? (
                  CHANNEL_LABELS[settings.channel]
                ) : (
                  <span className="subtle">未配置</span>
                )}
              </dd>
            </div>
            <div>
              <dt>机器人地址</dt>
              <dd>
                {settings.hasWebhook ? (
                  <span className="badge badge-neutral badge-sm">已保存</span>
                ) : (
                  <span className="subtle">未配置</span>
                )}
              </dd>
            </div>
            <div>
              <dt>加签密钥</dt>
              <dd>
                {settings.hasSecret ? (
                  <span className="badge badge-neutral badge-sm">已保存</span>
                ) : (
                  <span className="subtle">未配置</span>
                )}
              </dd>
            </div>
            <div>
              <dt>提醒时机</dt>
              <dd>{renderTriggerSummary(settings)}</dd>
            </div>
          </dl>
          <p className="muted text-xs" data-testid="notification-http-note">
            说明：HTTP
            地址下浏览器不允许桌面通知，如需离开页面后接收提醒请配置上方群机器人。
          </p>
          <p className="muted text-xs" data-testid="notification-readonly-hint">
            仅项目所有者可修改会话提醒配置。
          </p>
        </div>
      ) : (
        <form
          noValidate
          className="stack"
          data-testid="notification-settings-form"
          onSubmit={(event) => void handleSave(event)}
        >
          <div className="panel">
            <label className="check" htmlFor="notification-enabled">
              <input
                id="notification-enabled"
                data-testid="notification-enabled"
                type="checkbox"
                checked={enabled}
                disabled={isFormBusy}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              <span>
                <strong>启用群机器人会话提醒</strong>
                <span className="muted text-xs" style={{ marginLeft: 8 }}>
                  启用后将按下方勾选时机向群机器人发送通知
                </span>
              </span>
            </label>
          </div>

          <div className="lqa-model-form-grid">
            <Field
              label="渠道"
              htmlFor="notification-channel"
              required={enabled}
              hint="选择群机器人所属平台。"
            >
              <select
                id="notification-channel"
                data-testid="notification-channel"
                className="form-select"
                value={channel}
                disabled={isFormBusy}
                onChange={(event) =>
                  setChannel(event.target.value as ChannelOption)
                }
              >
                <option value="">请选择渠道</option>
                <option value="wecom">企业微信</option>
                <option value="dingtalk">钉钉</option>
                <option value="feishu">飞书</option>
              </select>
            </Field>

            <Field
              label="机器人地址"
              htmlFor="notification-webhook-url"
              required={enabled && !settings.hasWebhook}
              className="is-wide"
              hint="仅支持 https:// 官方机器人域名（qyapi.weixin.qq.com / oapi.dingtalk.com / open.feishu.cn / open.larksuite.com）；仅支持写入，界面不会回显。"
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 'var(--space-2)',
                }}
              >
                <input
                  id="notification-webhook-url"
                  data-testid="notification-webhook-url"
                  type="password"
                  autoComplete="new-password"
                  className="form-input"
                  placeholder={
                    settings.hasWebhook
                      ? '已保存，留空不修改'
                      : '输入群机器人 Webhook 地址（https://...）'
                  }
                  maxLength={2048}
                  value={webhookUrl}
                  disabled={isFormBusy}
                  onChange={(event) => setWebhookUrl(event.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  data-testid="btn-clear-notification-webhook"
                  disabled={
                    isFormBusy ||
                    (!settings.hasWebhook && webhookUrl.length === 0)
                  }
                  onClick={() => void handleClearWebhook()}
                >
                  {clearingWebhook ? '清除中…' : '清除'}
                </button>
              </div>
            </Field>

            <Field
              label="加签密钥"
              htmlFor="notification-secret"
              optional
              className="is-wide"
              hint={
                channel === 'wecom'
                  ? '企业微信自定义机器人通常无需填写加签密钥；若此前已保存密钥可点击「清除」。'
                  : '钉钉安全设置选「加签」或飞书启用签名校验时填写，仅支持写入，不会回显。'
              }
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 'var(--space-2)',
                }}
              >
                <input
                  id="notification-secret"
                  data-testid="notification-secret"
                  type="password"
                  autoComplete="new-password"
                  className="form-input"
                  placeholder={
                    settings.hasSecret
                      ? '已保存，留空不修改'
                      : '钉钉或飞书加签密钥（可选）'
                  }
                  maxLength={512}
                  value={secret}
                  disabled={isFormBusy}
                  onChange={(event) => setSecret(event.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  data-testid="btn-clear-notification-secret"
                  disabled={
                    isFormBusy || (!settings.hasSecret && secret.length === 0)
                  }
                  onClick={() => void handleClearSecret()}
                >
                  {clearingSecret ? '清除中…' : '清除'}
                </button>
              </div>
            </Field>
          </div>

          <div
            className="panel"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 'var(--space-4)',
            }}
          >
            <label className="check" htmlFor="notification-notify-finished">
              <input
                id="notification-notify-finished"
                data-testid="notification-notify-finished"
                type="checkbox"
                checked={notifyFinished}
                disabled={isFormBusy}
                onChange={(event) => setNotifyFinished(event.target.checked)}
              />
              <span>会话完成时提醒</span>
            </label>

            <label className="check" htmlFor="notification-notify-questions">
              <input
                id="notification-notify-questions"
                data-testid="notification-notify-questions"
                type="checkbox"
                checked={notifyQuestions}
                disabled={isFormBusy}
                onChange={(event) => setNotifyQuestions(event.target.checked)}
              />
              <span>主 AI 提问时提醒</span>
            </label>
          </div>

          <div className="stack stack-xs">
            <p className="muted text-xs" data-testid="notification-bot-guide">
              添加自定义机器人并复制 Webhook 地址：企业微信：群设置 →
              群机器人；钉钉：群设置 → 智能群助手 → 添加机器人 →
              自定义（安全设置选「加签」时填写密钥）；飞书：群设置 → 群机器人 →
              添加自定义机器人。
            </p>
            <p className="muted text-xs" data-testid="notification-http-note">
              说明：HTTP
              地址下浏览器不允许桌面通知，如需离开页面后接收提醒请配置上方群机器人。
            </p>
          </div>

          {saveError && (
            <Alert
              tone={versionConflict ? 'warning' : 'danger'}
              role="alert"
              testId={
                versionConflict
                  ? 'notification-version-conflict'
                  : 'notification-save-error'
              }
              action={
                versionConflict ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="btn-reload-notification"
                    disabled={loading || isFormBusy}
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
            <Alert
              tone="success"
              role="status"
              testId="notification-save-success"
            >
              {saveSuccess}
            </Alert>
          )}

          {testResult && (
            <Alert
              tone={testResult.ok ? 'success' : 'danger'}
              role={testResult.ok ? 'status' : 'alert'}
              testId="notification-test-result"
            >
              <div>{testResult.message}</div>
              {isDirty && (
                <div className="muted text-xs" style={{ marginTop: 4 }}>
                  提示：测试消息使用的是已保存的配置；若刚修改了上方字段，请先点击「保存」再发送测试消息。
                </div>
              )}
            </Alert>
          )}

          <div className="card-footer" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="btn-test-notification"
              disabled={isFormBusy}
              onClick={() => void handleTest()}
            >
              <AppIcon name="send" size={15} />
              {testing ? '发送中…' : '发送测试消息'}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="btn-save-notification"
              disabled={isFormBusy}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      )}
    </Section>
  );
};
