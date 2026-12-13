/* global document, history */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import {
  captureBrowserSnapshot,
  resolveTarget,
  sameSnapshotTargetLocation,
} from '../dist/index.js';

test(
  'P50: a remounted field retains its form slot; the same element survives a route change, but a remount after it, frame replacement and reload do not',
  { timeout: 30000 },
  async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const pageId = randomUUID();
      await page.route('https://fixture.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<!doctype html><form><input aria-label="编号"></form><iframe srcdoc='<input aria-label="子字段">'></iframe>`,
        }),
      );
      await page.goto('https://fixture.test/form?view=1');
      const capture = async (name = '编号') => {
        const snapshot = await captureBrowserSnapshot(page, { pageId });
        const node = snapshot.nodes.find((n) => n.name === name);
        assert.ok(node);
        const target = {
          snapshotId: snapshot.snapshotId,
          pageId,
          nodeId: node.nodeId,
          frameId: node.frameId,
        };
        return { snapshot, target };
      };
      const first = await capture();
      await page.evaluate(() => {
        const input = document.querySelector('input');
        input.replaceWith(input.cloneNode());
        document.body.prepend(document.createElement('button'));
      });
      const fresh = await capture();
      assert.notEqual(fresh.target.nodeId, first.target.nodeId);
      assert.equal(
        await sameSnapshotTargetLocation(page, first.target, fresh.target),
        true,
      );
      const resolved = await resolveTarget(page, fresh.target, fresh.snapshot);
      assert.equal(resolved.status, 'resolved');
      await resolved.elementHandle.fill('123');
      await resolved.elementHandle.dispose();
      assert.equal(await page.locator('input').inputValue(), '123');
      const child = await capture('子字段');
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            const frame = document.querySelector('iframe');
            const copy = frame.cloneNode();
            copy.onload = () => resolve();
            frame.replaceWith(copy);
          }),
      );
      assert.equal(
        await sameSnapshotTargetLocation(
          page,
          child.target,
          (await capture('子字段')).target,
        ),
        false,
      );
      await page.evaluate(() => history.replaceState(null, '', '?view=2#tab'));
      const navigated = await capture();
      assert.equal(
        await sameSnapshotTargetLocation(page, fresh.target, navigated.target),
        true,
        'the same connected element is still the same control',
      );
      await page.evaluate(() => {
        history.replaceState(null, '', '?view=3');
        const input = document.querySelector('input');
        input.replaceWith(input.cloneNode());
      });
      assert.equal(
        await sameSnapshotTargetLocation(
          page,
          navigated.target,
          (await capture()).target,
        ),
        false,
        'a remount after a route change is not trusted',
      );
      await page.reload();
      assert.equal(
        await sameSnapshotTargetLocation(
          page,
          navigated.target,
          (await capture()).target,
        ),
        false,
      );
    } finally {
      await browser.close();
    }
  },
);
