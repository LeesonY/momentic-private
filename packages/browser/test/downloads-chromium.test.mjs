/* global window */
// Real Chromium: a page-triggered attachment is returned as observation evidence,
// without reading the download body or saving an artifact.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

function identity() {
  return {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  };
}

async function withServer(run) {
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/download')) {
      response.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="quarterly-report.csv"',
      });
      response.end('metric,value\npassed,1\n');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><body>
      <main><a id="download" href="/download?token=private-download-token" download>下载报表</a></main>
    </body></html>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

function targetFor(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId,
  };
}

test('clicking a download link exposes the real browser download event in the action snapshot', async () => {
  await withServer(async (origin) => {
    const manager = new BrowserManager();
    const session = await manager.createSession({
      ...identity(),
      mode: 'non_submitting',
      allowedOrigins: [origin],
    });
    try {
      const navigation = await session.executeTool({
        name: 'navigate',
        args: { url: origin },
      });
      assert.equal(navigation.status, 'succeeded');
      const before = await session.getSnapshot();
      const link = before.nodes.find(
        (node) => node.role === 'link' && node.name === '下载报表',
      );
      assert.ok(link);

      const result = await session.executeTool({
        name: 'click',
        args: { target: targetFor(before, link) },
      });
      assert.equal(result.status, 'succeeded');

      let observed = result.data;
      if (
        !observed.downloads?.some((download) => download.status === 'completed')
      )
        observed = await session.getSnapshot({ forceFresh: true });
      assert.equal(observed.downloads?.length, 1);
      assert.deepEqual(observed.downloads[0], {
        suggestedFilename: 'quarterly-report.csv',
        url: `${origin}/download?token=[redacted]`,
        status: 'completed',
        failureReason: null,
      });
      assert.equal(
        JSON.stringify(observed).includes('private-download-token'),
        false,
      );
    } finally {
      await session.close();
      await manager.close();
    }
  });
});
