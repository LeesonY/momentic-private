import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { BrowserManager } from '../dist/index.js';

const execFile = promisify(execFileCallback);

function isChromiumExecutable(executablePath) {
  const name = basename(executablePath);
  if (/crashpad/i.test(name)) return false;
  return /^(?:chrome(?:-headless-shell)?|chromium(?:-browser|-headless-shell)?|headless[_-]shell|google-chrome(?:-(?:stable|beta|unstable))?|google chrome(?: for testing)?)(?:\.exe)?$/i.test(
    name,
  );
}

function isChromiumMainBrowserProcess(argv) {
  if (argv.length === 0 || !isChromiumExecutable(argv[0])) return false;
  if (argv.some((arg) => arg.startsWith('--type='))) return false;
  return argv.some(
    (arg) =>
      arg === '--remote-debugging-pipe' ||
      arg.startsWith('--remote-debugging-port=') ||
      arg.startsWith('--user-data-dir='),
  );
}

function hasDisableDevShmUsageFlag(argv) {
  return argv.some(
    (arg) =>
      arg === '--disable-dev-shm-usage' ||
      arg.startsWith('--disable-dev-shm-usage='),
  );
}

function isDescendantPid(pid, rootPid, ppidByPid) {
  let current = ppidByPid.get(pid);
  const seen = new Set([pid]);
  while (current && !seen.has(current)) {
    if (current === rootPid) return true;
    if (current <= 1) return false;
    seen.add(current);
    current = ppidByPid.get(current);
  }
  return false;
}

async function readLinuxDescendantProcesses(rootPid) {
  const entries = await readdir('/proc');
  const ppidByPid = new Map();

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    let status;
    try {
      status = await readFile(`/proc/${pid}/status`, 'utf8');
    } catch {
      continue;
    }
    const match = /^PPid:\s+(\d+)$/m.exec(status);
    if (match) {
      ppidByPid.set(pid, Number(match[1]));
    }
  }

  const descendants = [];
  for (const pid of ppidByPid.keys()) {
    if (!isDescendantPid(pid, rootPid, ppidByPid)) continue;
    let rawCmdline;
    try {
      rawCmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    } catch {
      continue;
    }
    const argv = rawCmdline.split('\0').filter((part) => part.length > 0);
    if (argv.length === 0) continue;
    descendants.push({
      pid,
      argv,
      commandLine: argv.join(' '),
    });
  }
  return descendants;
}

async function readPosixDescendantProcesses(rootPid) {
  const { stdout } = await execFile('ps', ['-eo', 'pid=,ppid=,args=']);
  const ppidByPid = new Map();
  const commandLineByPid = new Map();

  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    ppidByPid.set(pid, ppid);
    commandLineByPid.set(pid, match[3].trim());
  }

  const descendants = [];
  for (const [pid, commandLine] of commandLineByPid.entries()) {
    if (!isDescendantPid(pid, rootPid, ppidByPid)) continue;
    const flagStart = commandLine.indexOf(' --');
    const executablePath = (
      flagStart === -1 ? commandLine : commandLine.slice(0, flagStart)
    ).trim();
    const flags =
      flagStart === -1
        ? []
        : commandLine
            .slice(flagStart + 1)
            .split(/\s+/)
            .filter(Boolean);
    const argv = executablePath ? [executablePath, ...flags] : flags;
    if (argv.length === 0) continue;
    descendants.push({ pid, argv, commandLine });
  }
  return descendants;
}

async function readDescendantProcesses(rootPid) {
  if (process.platform === 'linux') {
    return readLinuxDescendantProcesses(rootPid);
  }
  return readPosixDescendantProcesses(rootPid);
}

test('P25: oversized full-page capture degrades to viewport and launch uses /dev/shm', async (t) => {
  const manager = new BrowserManager();
  t.after(async () => manager.close());

  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: ['http://fixture.example.test'],
    mode: 'non_submitting',
  });
  t.after(async () => session.close());

  const page = session.getPage();
  await page.setContent(`<!doctype html>
    <html><head><style>html,body{margin:0}#tall{height:24000px;background:linear-gradient(red,blue)}</style></head>
    <body><main id="tall">P25 tall screenshot fixture</main></body></html>`);
  const artifact = await session.captureScreenshot({ fullPage: true });
  assert.equal(artifact.status, 'degraded');
  assert.match(artifact.error ?? '', /FULL_PAGE_SCREENSHOT_DOWNGRADED/);
  assert.ok(artifact.bytes !== null && artifact.bytes > 0);

  const browser = page.context().browser();
  assert.ok(browser?.isConnected(), 'Playwright must expose a live Browser');

  const descendants = await readDescendantProcesses(process.pid);
  const mainProcesses = descendants.filter((proc) =>
    isChromiumMainBrowserProcess(proc.argv),
  );
  assert.equal(
    mainProcesses.length,
    1,
    `Expected exactly 1 Chromium main browser process under pid ${process.pid}, found ${mainProcesses.length}`,
  );
  const [mainProcess] = mainProcesses;
  assert.ok(
    mainProcess.argv.some(
      (arg) => arg === '--headless' || arg.startsWith('--headless='),
    ),
    `Expected headless Chromium launch args, got: ${mainProcess.commandLine}`,
  );
  assert.ok(
    mainProcess.argv.some((arg) => arg.startsWith('--user-data-dir=')),
    `Expected Playwright user-data-dir launch arg, got: ${mainProcess.commandLine}`,
  );
  assert.ok(
    !hasDisableDevShmUsageFlag(mainProcess.argv),
    `Chromium main process (pid ${mainProcess.pid}) must not receive --disable-dev-shm-usage: ${mainProcess.commandLine}`,
  );
  assert.doesNotMatch(
    mainProcess.commandLine,
    /(?:^|\s)--disable-dev-shm-usage(?:=|\s|$)/,
  );
  for (const proc of descendants) {
    assert.ok(
      !hasDisableDevShmUsageFlag(proc.argv),
      `Descendant process (pid ${proc.pid}) must not receive --disable-dev-shm-usage: ${proc.commandLine}`,
    );
  }

  if (typeof browser.newBrowserCDPSession === 'function') {
    const cdp = await browser.newBrowserCDPSession();
    try {
      const info = await cdp.send('SystemInfo.getInfo').catch(() => null);
      if (
        typeof info?.commandLine === 'string' &&
        info.commandLine.length > 0
      ) {
        assert.doesNotMatch(
          info.commandLine,
          /(?:^|\s)--disable-dev-shm-usage(?:=|\s|$)/,
        );
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  }
});
