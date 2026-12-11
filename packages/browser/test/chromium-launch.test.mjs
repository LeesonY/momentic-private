import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';
import { CHROMIUM_LAUNCH_ARGS } from '../dist/index.js';

const disabledFeatures = () => {
  const switches = CHROMIUM_LAUNCH_ARGS.filter((arg) =>
    arg.startsWith('--disable-features='),
  );
  assert.equal(switches.length, 1, 'Chromium honours only the last switch');
  return switches[0].slice('--disable-features='.length).split(',');
};

test('the disabled-features switch keeps every feature Playwright turns off', () => {
  const require = createRequire(import.meta.url);
  const core = path.dirname(
    createRequire(require.resolve('playwright/package.json')).resolve(
      'playwright-core/package.json',
    ),
  );
  const bundle = readFileSync(path.join(core, 'lib/coreBundle.js'), 'utf8');
  const list = /disabledFeatures = \[([\s\S]*?)\]\.filter\(Boolean\)/.exec(
    bundle,
  )?.[1];
  assert.ok(list, 'Playwright still ships its list in lib/coreBundle.js');
  const shipped = [...list.matchAll(/^\s*"([A-Za-z]+)"/gm)].map(([, n]) => n);
  assert.ok(shipped.length > 10);
  const ours = disabledFeatures();
  assert.deepEqual(
    shipped.filter((name) => !ours.includes(name)),
    [],
  );
});

test('Local Network Access checks are off, and the sandbox stays on', () => {
  assert.ok(disabledFeatures().includes('LocalNetworkAccessChecks'));
  assert.ok(!CHROMIUM_LAUNCH_ARGS.some((arg) => arg.includes('no-sandbox')));
});
