import type { LaunchOptions } from 'playwright';

/**
 * Features Playwright 1.63 turns off by default. Chromium honours only the last
 * `--disable-features` switch, so adding one of ours must repeat this list.
 * chromium-launch.test.mjs fails when an upgrade adds an entry.
 */
const PLAYWRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'HttpsUpgrades',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'BlockOriginHeaderModificationOnRedirect',
  'Translate',
  'AutoDeElevate',
  'OptimizationHints',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
] as const;

/**
 * Private sign-in answers every request itself (route.fetch + route.fulfill),
 * so Chromium does not know which address the signed-in document came from and
 * treats it as public. Once that route is removed, Local Network Access then
 * blocks the page's own scripts, styles and API calls to an intranet target:
 * menus stop opening and the application reports a server error. Which hosts a
 * task may reach is enforced by allowedOrigins, not by this browser check.
 */
export const CHROMIUM_LAUNCH_ARGS: readonly string[] = [
  `--disable-features=${[
    ...PLAYWRIGHT_DISABLED_FEATURES,
    'LocalNetworkAccessChecks',
  ].join(',')}`,
];

/** Options of every Chromium the Worker starts. */
export function chromiumLaunchOptions(): LaunchOptions {
  return {
    headless: true,
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-dev-shm-usage'],
    args: [...CHROMIUM_LAUNCH_ARGS], // DO NOT pass --no-sandbox
  };
}
