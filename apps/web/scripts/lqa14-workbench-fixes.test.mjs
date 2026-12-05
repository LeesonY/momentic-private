import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  isSelectedRecentRun,
  isUnauthenticatedApiError,
  loginSessionExpiredNotice,
  plannerRetryMessage,
  selectedWorkbenchRunId,
  workbenchComposerControls,
} from '../src/components/session/workbenchState.ts';
import { projectMemberIdentity } from '../src/components/members/memberDisplay.ts';

const coordinatorTask = (patch = {}) => ({
  id: 'coordinator-plan',
  runId: 'run-1',
  role: 'coordinator',
  status: 'queued',
  summary: 'plan',
  attempt: 2,
  elapsedSeconds: 0,
  ...patch,
});

test('queued planner retries are presented as a retry instead of an empty agent list', () => {
  assert.equal(plannerRetryMessage([]), null);
  assert.equal(plannerRetryMessage([coordinatorTask({ attempt: 1 })]), null);
  assert.equal(
    plannerRetryMessage([coordinatorTask()]),
    '主 AI 正在等待重试规划（第 2 次）',
  );
  assert.equal(
    plannerRetryMessage([coordinatorTask({ status: 'running', attempt: 3 })]),
    '主 AI 正在重试规划（第 3 次）',
  );
  assert.equal(
    plannerRetryMessage([
      coordinatorTask({ id: 'retry-2', attempt: 2 }),
      coordinatorTask({ id: 'retry-3', attempt: 3 }),
      coordinatorTask({ id: 'browser', role: 'executor', attempt: 4 }),
      coordinatorTask({ id: 'finished', status: 'succeeded', attempt: 5 }),
    ]),
    '主 AI 正在等待重试规划（第 3 次）',
  );
});

test('workbench uses a direct run deep link before fallback and keeps the selected sidebar item aligned', () => {
  assert.equal(
    selectedWorkbenchRunId('deep-linked-run', 'recent-run'),
    'deep-linked-run',
  );
  assert.equal(selectedWorkbenchRunId(undefined, 'recent-run'), 'recent-run');
  assert.equal(
    isSelectedRecentRun('workbench', 'deep-linked-run', 'deep-linked-run'),
    true,
  );
  assert.equal(
    isSelectedRecentRun('workbench', 'deep-linked-run', 'other-run'),
    false,
  );
  assert.equal(
    isSelectedRecentRun('sessions', 'deep-linked-run', 'deep-linked-run'),
    false,
  );

  const workbench = readFileSync(
    new URL('../src/pages/WorkbenchPage.tsx', import.meta.url),
    'utf8',
  );
  const recentRuns = readFileSync(
    new URL('../src/components/layout/RecentRuns.tsx', import.meta.url),
    'utf8',
  );
  const sessionPane = readFileSync(
    new URL('../src/components/session/SessionPane.tsx', import.meta.url),
    'utf8',
  );
  assert.match(sessionPane, /const retryStatus = plannerRetryMessage\(tasks\)/);
  assert.match(sessionPane, /data-testid="planner-retry-status"/);
  assert.match(sessionPane, /retryStatus \? null/);
  assert.match(workbench, /selectedWorkbenchRunId\(routeParams\.runId/);
  assert.match(workbench, /<RunStoreProvider runId=\{selectedRunId\}/);
  assert.match(recentRuns, /isSelectedRecentRun\(/);
});

test('active workbench always keeps a stop control while a non-empty message can also be sent', () => {
  assert.deepEqual(workbenchComposerControls(true, false), {
    showStop: true,
    showSend: false,
  });
  assert.deepEqual(workbenchComposerControls(true, true), {
    showStop: true,
    showSend: true,
  });
  assert.deepEqual(workbenchComposerControls(false, false), {
    showStop: false,
    showSend: true,
  });
  const source = readFileSync(
    new URL('../src/pages/WorkbenchPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(source, /composerControls\.showStop/);
  assert.match(source, /data-testid="btn-cancel-run"/);
});

test('project members display safe directory name and email, with UUID only as a last resort', () => {
  assert.deepEqual(
    projectMemberIdentity({
      userId: 'member-uuid',
      role: 'viewer',
      displayName: '项目成员甲',
      email: 'member@example.test',
    }),
    { primary: '项目成员甲', secondary: 'member@example.test' },
  );
  assert.deepEqual(
    projectMemberIdentity(
      { userId: 'member-uuid', role: 'viewer' },
      { displayName: '目录姓名', email: 'directory@example.test' },
    ),
    { primary: '目录姓名', secondary: 'directory@example.test' },
  );
  assert.deepEqual(
    projectMemberIdentity({ userId: 'member-uuid', role: 'viewer' }),
    {
      primary: 'member-uuid',
    },
  );
  const page = readFileSync(
    new URL('../src/pages/MembersOpsPage.tsx', import.meta.url),
    'utf8',
  );
  assert.match(page, /projectMemberIdentity\(m, directoryUser\)/);
  assert.match(
    page,
    /members: draftMembers\.map\(\(\{ userId, role \}\) => \(\{ userId, role \}\)\)/,
  );
});

test('session expiry errors are identified using the existing API status/code shape and routed to login notice', () => {
  assert.equal(isUnauthenticatedApiError({ status: 401 }), true);
  assert.equal(isUnauthenticatedApiError({ code: 'UNAUTHENTICATED' }), true);
  assert.equal(
    isUnauthenticatedApiError({ status: 403, code: 'FORBIDDEN' }),
    false,
  );
  assert.equal(isUnauthenticatedApiError(new Error('network error')), false);
  assert.equal(
    loginSessionExpiredNotice({ sessionExpired: '1' }),
    '登录状态已过期，请重新登录后继续。',
  );
  assert.equal(loginSessionExpiredNotice({}), null);

  const loginPage = readFileSync(
    new URL('../src/pages/LoginPage.tsx', import.meta.url),
    'utf8',
  );
  const watcher = readFileSync(
    new URL(
      '../src/components/layout/SessionNotificationWatcher.tsx',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(loginPage, /testId="login-session-expired"/);
  assert.match(loginPage, /placeholder="name@example\.com"/);
  assert.match(watcher, /stopForExpiredSession/);
  assert.match(
    watcher,
    /setRouteRef\.current\('login', \{ sessionExpired: '1' \}\)/,
  );
  assert.match(watcher, /window\.clearInterval\(timer\)/);
});
