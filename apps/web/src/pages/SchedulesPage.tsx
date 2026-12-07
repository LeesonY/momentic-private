import React, { useCallback, useEffect, useState } from 'react';
import type {
  Environment,
  AuthProfile,
  Member,
  RunCreate,
  ScheduleOccurrence,
} from '@localqa/contracts';
import type {
  Schedule,
  ScheduleCreate,
  RegressionRunCreate,
  SavedCase,
} from '../api/types.ts';
import { useApp } from '../state/AppContext.tsx';
import { defaultApiClient } from '../api/index.ts';
import { Page } from '../components/layout/Page.tsx';
import { Modal } from '../components/ui/Modal.tsx';
import { Field } from '../components/ui/Field.tsx';
import { Alert } from '../components/ui/Alert.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { AppIcon } from '../components/ui/AppIcon.tsx';
import { recordRunStartupNotice } from '../components/sessions/sessionMeta.ts';

type Kind = 'smoke' | 'regression';
type Draft = {
  name: string;
  cron: string;
  timezone: string;
  kind: Kind;
  targetUrl: string;
  environmentId: string;
  authProfileId: string;
  caseVersionIds: string[];
  overlapPolicy: 'skip' | 'queue';
  missedPolicy: 'skip' | 'catchup_one';
  enabled: boolean;
};

function initialDraft(): Draft {
  return {
    name: '',
    cron: '0 9 * * 1-5',
    timezone:
      Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
    kind: 'smoke',
    targetUrl: '',
    environmentId: '',
    authProfileId: '',
    caseVersionIds: [],
    overlapPolicy: 'skip',
    missedPolicy: 'skip',
    enabled: true,
  };
}

function editDraft(schedule: Schedule): Draft {
  const template = schedule.runTemplate as RunCreate & RegressionRunCreate;
  return {
    name: schedule.name,
    cron: schedule.cron,
    timezone: schedule.timezone,
    kind: schedule.templateKind,
    targetUrl: template.targetUrl ?? '',
    environmentId: template.environmentId ?? '',
    authProfileId: template.authProfileId ?? '',
    caseVersionIds: template.caseVersionIds ?? [],
    overlapPolicy: schedule.overlapPolicy,
    missedPolicy: schedule.missedPolicy,
    enabled: schedule.enabled,
  };
}

function errorText(error: unknown): string {
  const e = error as { status?: number; message?: string };
  if (e?.status === 409) return '版本冲突或已有未完成运行，请刷新后重试。';
  if (e?.status === 403) return '无权操作该项目的定时任务。';
  return e?.message || '操作失败，请检查输入或网络连接。';
}

// Mo's schedule presets; anything else stays a custom cron.
const CRON_PRESETS = [
  { cron: '0 * * * *', label: '每小时', text: '每小时整点执行' },
  { cron: '0 9 * * *', label: '每天', text: '每天 09:00 执行' },
  { cron: '0 9 * * 1-5', label: '工作日', text: '周一至周五 09:00 执行' },
  { cron: '0 9 * * 1', label: '每周', text: '每周一 09:00 执行' },
];

export const SchedulesPage: React.FC = () => {
  const { currentProject, currentUser, setRoute, isMock } = useApp();
  const projectId = currentProject?.id;
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [authProfiles, setAuthProfiles] = useState<AuthProfile[]>([]);
  const [approvedCases, setApprovedCases] = useState<SavedCase[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [casesTruncated, setCasesTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editor, setEditor] = useState(false);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [draft, setDraft] = useState<Draft>(initialDraft);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [occurrences, setOccurrences] = useState<ScheduleOccurrence[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  const member = members.find((m) => m.userId === currentUser?.id);
  const canManage =
    currentUser?.globalRole === 'admin' ||
    member?.role === 'owner' ||
    member?.role === 'operator';

  const reload = useCallback(async () => {
    if (!projectId) return;
    const response = await defaultApiClient.listSchedules(projectId, {
      limit: 30,
    });
    setSchedules(response.items);
    setNextCursor(response.nextCursor);
  }, [projectId]);

  useEffect(() => {
    let active = true;
    setSchedules([]);
    setNextCursor(null);
    setHistoryId(null);
    setOccurrences([]);
    setEditor(false);
    setEditing(null);
    setDraft(initialDraft());
    setError(null);
    setNotice(null);
    if (!projectId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void (async () => {
      try {
        const [s, e, a, m, firstCases] = await Promise.all([
          defaultApiClient.listSchedules(projectId, { limit: 30 }),
          defaultApiClient.listEnvironments(projectId),
          defaultApiClient.listAuthProfiles(projectId),
          defaultApiClient.listMembers(projectId),
          defaultApiClient.listSavedCases(projectId, {
            status: 'active',
            limit: 100,
          }),
        ]);
        const cases = [...firstCases.items];
        let cursor = firstCases.nextCursor;
        // Bound initial discovery; API rechecks approval at execution time.
        for (let page = 0; cursor && page < 4; page++) {
          const next = await defaultApiClient.listSavedCases(projectId, {
            status: 'active',
            limit: 100,
            cursor,
          });
          cases.push(...next.items);
          cursor = next.nextCursor;
        }
        if (!active) return;
        setSchedules(s.items);
        setNextCursor(s.nextCursor);
        setEnvironments(e.items);
        setAuthProfiles(a.items);
        setMembers(m.items);
        setApprovedCases(cases.filter((c) => !!c.currentApprovedVersionId));
        setCasesTruncated(!!cursor);
      } catch (e) {
        if (active) setError(errorText(e));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [projectId]);

  function beginCreate() {
    setEditing(null);
    setDraft(initialDraft());
    setEditor(true);
    setError(null);
  }
  function beginEdit(schedule: Schedule) {
    setEditing(schedule);
    setDraft(editDraft(schedule));
    setEditor(true);
    setError(null);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!projectId || busy || !canManage) return;
    setError(null);
    setNotice(null);
    try {
      if (!draft.name.trim() || draft.name.trim().length > 120)
        throw new Error('计划名称不能为空，且不能超过 120 个字符。');
      if (draft.cron.trim().split(/\s+/).length !== 5)
        throw new Error('仅支持五段 Cron：分钟 小时 日期 月份 星期。');
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: draft.timezone }).format();
      } catch {
        throw new Error('请输入有效的 IANA 时区，例如 Asia/Shanghai。');
      }
      let runTemplate: ScheduleCreate['runTemplate'];
      if (draft.kind === 'smoke') {
        const url = new URL(draft.targetUrl.trim());
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new Error('请填写有效的 http(s) 目标 URL。');
        runTemplate = {
          projectId,
          targetUrl: url.href,
          ...(draft.environmentId && { environmentId: draft.environmentId }),
          ...(draft.authProfileId && { authProfileId: draft.authProfileId }),
        };
      } else {
        if (!draft.caseVersionIds.length)
          throw new Error('至少选择一条已批准的用例版本。');
        runTemplate = {
          projectId,
          caseVersionIds: draft.caseVersionIds as [string, ...string[]],
          ...(draft.environmentId && { environmentId: draft.environmentId }),
          ...(draft.authProfileId && { authProfileId: draft.authProfileId }),
        };
      }
      const input: ScheduleCreate = {
        name: draft.name.trim(),
        cron: draft.cron.trim(),
        timezone: draft.timezone.trim(),
        templateKind: draft.kind,
        runTemplate,
        overlapPolicy: draft.overlapPolicy,
        missedPolicy: draft.missedPolicy,
        enabled: draft.enabled,
      };
      setBusy(true);
      if (editing) {
        await defaultApiClient.updateSchedule(editing.id, {
          expectedVersion: editing.version,
          ...input,
        });
      } else {
        await defaultApiClient.createSchedule(projectId, input);
      }
      await reload();
      setNotice(
        editing
          ? '定时计划已更新，既有 occurrence 的配置不会改变。'
          : '定时计划已创建。',
      );
      setEditor(false);
      setEditing(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(schedule: Schedule) {
    if (busy || !canManage) return;
    setBusy(true);
    setError(null);
    try {
      await defaultApiClient.updateSchedule(schedule.id, {
        expectedVersion: schedule.version,
        enabled: !schedule.enabled,
      });
      await reload();
      setNotice(schedule.enabled ? '定时计划已暂停。' : '定时计划已启用。');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function runNow(schedule: Schedule) {
    if (busy || !canManage || !schedule.enabled) return;
    setBusy(true);
    setError(null);
    try {
      const run = await defaultApiClient.runScheduleNow(schedule.id);
      recordRunStartupNotice(run);
      setRoute('workbench', { runId: run.id });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function showHistory(scheduleId: string, cursor?: string) {
    if (historyLoading) return;
    if (!cursor && historyId === scheduleId) {
      setHistoryId(null);
      return;
    }
    setHistoryLoading(true);
    setError(null);
    try {
      const page = await defaultApiClient.listScheduleOccurrences(scheduleId, {
        limit: 30,
        ...(cursor ? { cursor } : {}),
      });
      setHistoryId(scheduleId);
      setOccurrences((old) => (cursor ? [...old, ...page.items] : page.items));
      setHistoryCursor(page.nextCursor);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setHistoryLoading(false);
    }
  }

  const loadMoreSchedules = () => {
    if (!projectId || !nextCursor) return;
    void defaultApiClient
      .listSchedules(projectId, { limit: 30, cursor: nextCursor })
      .then((page) => {
        setSchedules((old) => [...old, ...page.items]);
        setNextCursor(page.nextCursor);
      })
      .catch((e) => setError(errorText(e)));
  };

  return (
    <Page
      testId="schedules-page"
      width="wide"
      title="定时回归"
      description={`${currentProject?.name ?? '请选择项目'} · 按 5 段 Cron 与 IANA 时区自动发起冒烟或已批准用例的回归运行。`}
      actions={
        <button
          className="btn btn-primary"
          type="button"
          disabled={!projectId || !canManage || busy || isMock}
          onClick={beginCreate}
          data-testid="btn-new-schedule"
        >
          <AppIcon name="plus" size={15} />
          新建计划
        </button>
      }
    >
      {isMock && (
        <Alert tone="warning">
          演示模式不会执行实际计划，切换到真实 API 后才能使用定时调度。
        </Alert>
      )}
      {error && (
        <Alert tone="danger" role="alert">
          {error}
        </Alert>
      )}
      {notice && (
        <Alert tone="success" role="status">
          {notice}
        </Alert>
      )}

      {editor && (
        <Modal
          title={editing ? '编辑定时计划' : '新建定时计划'}
          size="lg"
          testId="schedule-editor"
          closeOnOverlay={!busy}
          onClose={() => {
            if (!busy) setEditor(false);
          }}
          footer={
            <>
              <button
                className="btn btn-ghost"
                type="button"
                disabled={busy}
                onClick={() => setEditor(false)}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                type="submit"
                form="schedule-editor-form"
                disabled={busy}
              >
                {busy ? '保存中…' : editing ? '保存计划' : '创建计划'}
              </button>
            </>
          }
        >
          <form id="schedule-editor-form" onSubmit={(e) => void save(e)}>
            <div className="grid-2">
              <Field label="名称" required htmlFor="schedule-name">
                <input
                  id="schedule-name"
                  className="form-input"
                  required
                  maxLength={120}
                  value={draft.name}
                  onChange={(e) =>
                    setDraft((d) => ({ ...d, name: e.target.value }))
                  }
                />
              </Field>
              <Field label="执行类型" required htmlFor="schedule-kind">
                <select
                  id="schedule-kind"
                  className="form-select"
                  value={draft.kind}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      kind: e.target.value as Kind,
                    }))
                  }
                >
                  <option value="smoke">冒烟测试</option>
                  <option value="regression">已批准用例回归</option>
                </select>
              </Field>
              <Field label="频率" htmlFor="schedule-preset">
                <select
                  id="schedule-preset"
                  className="form-select"
                  value={
                    CRON_PRESETS.find((p) => p.cron === draft.cron)?.cron ?? ''
                  }
                  onChange={(e) => {
                    if (e.target.value)
                      setDraft((d) => ({ ...d, cron: e.target.value }));
                  }}
                >
                  {CRON_PRESETS.map((preset) => (
                    <option key={preset.cron} value={preset.cron}>
                      {preset.label}
                    </option>
                  ))}
                  <option value="">自定义</option>
                </select>
              </Field>
              <Field
                label="Cron（5 段）"
                required
                hint={
                  CRON_PRESETS.find((p) => p.cron === draft.cron)?.text ??
                  '自定义时间：分 时 日 月 周'
                }
                htmlFor="schedule-cron"
              >
                <input
                  id="schedule-cron"
                  className="form-input is-mono"
                  required
                  value={draft.cron}
                  placeholder="0 9 * * 1-5"
                  onChange={(e) =>
                    setDraft((d) => ({ ...d, cron: e.target.value }))
                  }
                />
              </Field>
              <Field label="IANA 时区" required htmlFor="schedule-timezone">
                <input
                  id="schedule-timezone"
                  className="form-input"
                  required
                  value={draft.timezone}
                  placeholder="Asia/Shanghai"
                  onChange={(e) =>
                    setDraft((d) => ({ ...d, timezone: e.target.value }))
                  }
                />
              </Field>
              {draft.kind === 'smoke' ? (
                <Field
                  label="目标 URL"
                  required
                  htmlFor="schedule-target-url"
                  className="span-all"
                >
                  <input
                    id="schedule-target-url"
                    type="url"
                    required
                    className="form-input"
                    value={draft.targetUrl}
                    placeholder="https://test.example.com/"
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, targetUrl: e.target.value }))
                    }
                  />
                </Field>
              ) : (
                <Field
                  label="已批准用例版本"
                  required
                  className="span-all"
                  hint={
                    casesTruncated
                      ? '用例超过 500 条，当前仅列出前 500 条。'
                      : `已选 ${draft.caseVersionIds.length} 个`
                  }
                >
                  <div className="lqa-check-list">
                    {!approvedCases.length && (
                      <p className="muted text-sm">
                        本项目暂无已批准、可执行的用例。
                      </p>
                    )}
                    {approvedCases.map((c) => (
                      <label key={c.id} className="check">
                        <input
                          type="checkbox"
                          checked={draft.caseVersionIds.includes(
                            c.currentApprovedVersionId!,
                          )}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              caseVersionIds: e.target.checked
                                ? [
                                    ...d.caseVersionIds,
                                    c.currentApprovedVersionId!,
                                  ]
                                : d.caseVersionIds.filter(
                                    (id) => id !== c.currentApprovedVersionId,
                                  ),
                            }))
                          }
                        />
                        <span>
                          {c.name}{' '}
                          <span className="subtle mono text-xs">{c.slug}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </Field>
              )}
              <Field label="执行环境" htmlFor="schedule-environment">
                <select
                  id="schedule-environment"
                  className="form-select"
                  value={draft.environmentId}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      environmentId: e.target.value,
                    }))
                  }
                >
                  <option value="">不指定</option>
                  {environments.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="认证配置" htmlFor="schedule-auth">
                <select
                  id="schedule-auth"
                  className="form-select"
                  value={draft.authProfileId}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      authProfileId: e.target.value,
                    }))
                  }
                >
                  <option value="">使用环境默认配置或不认证</option>
                  {authProfiles
                    .filter((a) => a.status === 'active')
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label="运行重叠时" htmlFor="schedule-overlap">
                <select
                  id="schedule-overlap"
                  className="form-select"
                  value={draft.overlapPolicy}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      overlapPolicy: e.target.value as Draft['overlapPolicy'],
                    }))
                  }
                >
                  <option value="skip">跳过本次</option>
                  <option value="queue">排队等待（最多一项）</option>
                </select>
              </Field>
              <Field label="错过执行时" htmlFor="schedule-missed">
                <select
                  id="schedule-missed"
                  className="form-select"
                  value={draft.missedPolicy}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      missedPolicy: e.target.value as Draft['missedPolicy'],
                    }))
                  }
                >
                  <option value="skip">跳过</option>
                  <option value="catchup_one">最多补执行一次</option>
                </select>
              </Field>
            </div>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, enabled: e.target.checked }))
                }
              />
              保存后立即启用
            </label>
          </form>
        </Modal>
      )}

      {loading ? (
        <div className="lqa-session-loading is-inline">正在加载定时计划…</div>
      ) : !schedules.length ? (
        <EmptyState
          icon="calendar"
          title="尚无定时计划"
          description="创建计划后，后台会按设定的时区自动发起运行。"
        />
      ) : (
        <div>
          <div className="card card-flush">
            <div className="table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>计划</th>
                    <th>触发时间</th>
                    <th>类型</th>
                    <th>策略</th>
                    <th>状态</th>
                    <th className="cell-actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {schedules.map((schedule) => (
                    <React.Fragment key={schedule.id}>
                      <tr>
                        <td>
                          <div className="cell-title">{schedule.name}</div>
                          <div className="cell-sub">v{schedule.version}</div>
                        </td>
                        <td>
                          <code>{schedule.cron}</code>
                          <div className="cell-sub">{schedule.timezone}</div>
                        </td>
                        <td>
                          <span
                            className={`badge ${schedule.templateKind === 'smoke' ? 'badge-info' : 'badge-primary'}`}
                          >
                            {schedule.templateKind === 'smoke'
                              ? '冒烟'
                              : '回归'}
                          </span>
                        </td>
                        <td className="text-sm muted">
                          {schedule.overlapPolicy === 'queue'
                            ? '重叠时排队'
                            : '重叠时跳过'}
                          {' · '}
                          {schedule.missedPolicy === 'catchup_one'
                            ? '错过补执行一次'
                            : '错过即跳过'}
                        </td>
                        <td>
                          <span
                            className={`badge badge-dot ${schedule.enabled ? 'badge-success' : 'badge-neutral'}`}
                          >
                            {schedule.enabled ? '已启用' : '已暂停'}
                          </span>
                        </td>
                        <td className="cell-actions">
                          <button
                            className="btn btn-ghost btn-sm"
                            type="button"
                            aria-expanded={historyId === schedule.id}
                            onClick={() => void showHistory(schedule.id)}
                          >
                            <AppIcon name="history" size={13} />
                            {historyId === schedule.id
                              ? '收起历史'
                              : '执行历史'}
                          </button>
                          {canManage && !isMock && (
                            <>
                              <button
                                className="btn btn-ghost btn-sm"
                                disabled={busy}
                                type="button"
                                onClick={() => beginEdit(schedule)}
                              >
                                编辑
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                disabled={busy}
                                type="button"
                                onClick={() => void toggleEnabled(schedule)}
                              >
                                {schedule.enabled ? '暂停' : '启用'}
                              </button>
                              <button
                                className="btn btn-secondary btn-sm"
                                disabled={busy || !schedule.enabled}
                                type="button"
                                onClick={() => void runNow(schedule)}
                              >
                                <AppIcon name="play" size={12} />
                                立即运行
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                      {historyId === schedule.id && (
                        <tr className="lqa-history-row">
                          <td colSpan={6}>
                            <div className="panel">
                              <div className="section-label">最近执行记录</div>
                              {historyLoading && !occurrences.length ? (
                                <p className="muted text-sm">加载中…</p>
                              ) : !occurrences.length ? (
                                <p className="muted text-sm">暂无执行记录。</p>
                              ) : (
                                <>
                                  <div className="table-container">
                                    <table className="data-table">
                                      <thead>
                                        <tr>
                                          <th>计划本地时间</th>
                                          <th>计划 UTC</th>
                                          <th>状态</th>
                                          <th>版本</th>
                                          <th className="cell-actions">运行</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {occurrences.map((o) => (
                                          <tr key={o.id}>
                                            <td>{o.scheduledLocal}</td>
                                            <td className="mono text-xs">
                                              {new Date(
                                                o.scheduledAt,
                                              ).toISOString()}
                                            </td>
                                            <td>
                                              <span className="badge badge-neutral">
                                                {o.status}
                                              </span>
                                            </td>
                                            <td>v{o.scheduleVersion}</td>
                                            <td className="cell-actions">
                                              {o.runId ? (
                                                <button
                                                  className="btn btn-link text-sm"
                                                  type="button"
                                                  onClick={() =>
                                                    setRoute('workbench', {
                                                      runId: o.runId!,
                                                    })
                                                  }
                                                >
                                                  查看运行
                                                </button>
                                              ) : (
                                                <span className="subtle">
                                                  —
                                                </span>
                                              )}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                  {historyCursor && (
                                    <div className="lqa-load-more">
                                      <button
                                        className="btn btn-secondary btn-sm"
                                        type="button"
                                        disabled={historyLoading}
                                        onClick={() =>
                                          void showHistory(
                                            schedule.id,
                                            historyCursor,
                                          )
                                        }
                                      >
                                        更多记录
                                      </button>
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {nextCursor && (
            <div className="lqa-load-more">
              <button
                className="btn btn-secondary"
                type="button"
                disabled={busy}
                onClick={loadMoreSchedules}
              >
                加载更多计划
              </button>
            </div>
          )}
        </div>
      )}
    </Page>
  );
};
