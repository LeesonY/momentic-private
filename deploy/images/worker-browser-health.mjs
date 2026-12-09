import { rm } from 'node:fs/promises';

/**
 * Inspect the persistent BrowserManager singleton during worker capacity probes.
 * Launching a disposable Chromium in capacityProbe() alone cannot detect a dead
 * Browser instance cached inside BrowserManager: if a disconnected handle is
 * still held, log `worker.browser.unhealthy`, clear the dead reference so the
 * next task can relaunch, and report unhealthy.
 */
export function checkPersistentBrowserHealth(
  browser,
  state = { lastLoggedDisconnectedAt: null },
  { warn = console.warn } = {},
) {
  const health =
    typeof browser?.getBrowserHealth === 'function'
      ? browser.getBrowserHealth()
      : typeof browser?.isBrowserConnected === 'function'
        ? {
            status: browser.isBrowserConnected() ? 'connected' : 'idle',
            connected: browser.isBrowserConnected(),
            hasBrowser: browser.isBrowserConnected(),
            lastDisconnectedAt: null,
          }
        : null;
  if (!health) return { healthy: true, reset: false, health: null };

  if (health.status === 'disconnected') {
    const reset =
      typeof browser?.resetDisconnectedBrowser === 'function'
        ? Boolean(browser.resetDisconnectedBrowser())
        : false;
    warn(
      JSON.stringify({
        event: 'worker.browser.unhealthy',
        status: health.status,
        connected: health.connected,
        hasBrowser: health.hasBrowser,
        lastDisconnectedAt: health.lastDisconnectedAt,
        reset,
      }),
    );
    return { healthy: false, reset, health };
  }

  if (
    health.status === 'idle' &&
    health.lastDisconnectedAt &&
    health.lastDisconnectedAt !== state.lastLoggedDisconnectedAt
  ) {
    state.lastLoggedDisconnectedAt = health.lastDisconnectedAt;
    warn(
      JSON.stringify({
        event: 'worker.browser.unhealthy',
        status: health.status,
        connected: health.connected,
        hasBrowser: health.hasBrowser,
        lastDisconnectedAt: health.lastDisconnectedAt,
        reset: false,
      }),
    );
  } else if (
    health.status === 'connected' &&
    state.lastLoggedDisconnectedAt !== null
  ) {
    state.lastLoggedDisconnectedAt = null;
  }

  return { healthy: true, reset: false, health };
}

export async function probePersistentBrowserHealth(
  browser,
  { scratch, rmFile = rm, state, warn } = {},
) {
  const result = checkPersistentBrowserHealth(browser, state, { warn });
  if (!result.healthy) {
    if (scratch) {
      await rmFile(`${scratch}/browser-ready`, { force: true }).catch(() => {});
    }
    throw Object.assign(
      new Error('Persistent BrowserManager is disconnected'),
      {
        code: 'BROWSER_UNAVAILABLE',
      },
    );
  }
  return result;
}
