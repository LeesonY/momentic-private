// Real Chromium download flow against a loopback-only fixture server.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

function identity() {
  return { projectId: randomUUID(), runId: randomUUID(), taskId: randomUUID() };
}

function zip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, raw] of entries) {
    const filename = Buffer.from(name);
    const body = Buffer.from(raw);
    const compressed = deflateRawSync(body);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const localFile = Buffer.concat([header, filename, compressed]);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(body.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    local.push(localFile);
    central.push(Buffer.concat([directory, filename]));
    offset += localFile.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const workbook = zip([
  ['[Content_Types].xml', '<Types/>'],
  [
    'xl/workbook.xml',
    '<workbook xmlns:r="urn:r"><sheets><sheet name="Users" sheetId="1" r:id="rId1"/></sheets></workbook>',
  ],
  [
    'xl/_rels/workbook.xml.rels',
    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
  ],
  [
    'xl/sharedStrings.xml',
    '<sst><si><t>姓名</t></si><si><t>状态</t></si><si><t>张三</t></si><si><t>启用</t></si></sst>',
  ],
  [
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row></sheetData></worksheet>',
  ],
]);
const document = zip([
  ['[Content_Types].xml', '<Types/>'],
  [
    'word/document.xml',
    '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>名单</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
  ],
]);
const bomb = zip([['xl/workbook.xml', Buffer.alloc(8 * 1024 * 1024 + 1, 65)]]);
const fixtures = new Map([
  ['users.xlsx', workbook],
  ['report.csv', Buffer.from('name,status\nAlice,active\n')],
  ['report.docx', document],
  ['empty.csv', Buffer.alloc(0)],
  ['fake.xlsx', Buffer.from('a,b\n1,2\n')],
  ['oversized.csv', Buffer.alloc(10 * 1024 * 1024 + 1, 65)],
  ['bomb.xlsx', bomb],
]);

async function withServer(run) {
  const server = createServer((request, response) => {
    const filename = decodeURIComponent(
      request.url?.slice('/download/'.length) ?? '',
    );
    if (request.url?.startsWith('/download/') && fixtures.has(filename)) {
      const body = fixtures.get(filename);
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${filename}"`,
      });
      response.end(body);
      return;
    }
    const links = [...fixtures.keys()]
      .map(
        (name) => `<a href="/download/${encodeURIComponent(name)}">${name}</a>`,
      )
      .join('<br>');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<!doctype html><html><body><main>${links}</main></body></html>`,
    );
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

test('Chromium reads bounded download summaries from local files and cleans every temporary download', async () => {
  await withServer(async (origin) => {
    const manager = new BrowserManager();
    const session = await manager.createSession({
      ...identity(),
      mode: 'non_submitting',
      allowedOrigins: [origin],
    });
    try {
      assert.equal(
        (await session.executeTool({ name: 'navigate', args: { url: origin } }))
          .status,
        'succeeded',
      );
      const expected = new Map([
        ['users.xlsx', /工作表「Users」：2 行（数据行 1），2 列/u],
        ['report.csv', /行数（含表头）：2；数据行数：1；列数：2/u],
        ['report.docx', /表格开头/u],
        ['empty.csv', /文件为空；行数：0/u],
        ['fake.xlsx', /扩展名与内容不符：\.xlsx，实际识别为 csv/u],
        ['oversized.csv', /超过 10 MiB 文件上限/u],
        ['bomb.xlsx', /压缩包结构无效或超出上限/u],
      ]);
      for (const [filename, summaryPattern] of expected) {
        const before = await session.getSnapshot({ forceFresh: true });
        const link = before.nodes.find(
          (node) => node.role === 'link' && node.name === filename,
        );
        assert.ok(link, `missing fixture link: ${filename}`);
        const result = await session.executeTool({
          name: 'click',
          args: { target: targetFor(before, link) },
        });
        assert.equal(result.status, 'succeeded');
        let observed = result.data;
        if (
          !observed.downloads?.some(
            (download) => download.status === 'completed',
          )
        )
          observed = await session.getSnapshot({ forceFresh: true });
        const download = observed.downloads?.find(
          (item) => item.status === 'completed',
        );
        assert.ok(download, `download not completed: ${filename}`);
        assert.match(download.contentSummary ?? '', summaryPattern);
        assert.equal(download.contentSummary?.includes('Playwright'), false);
      }
    } finally {
      await session.close();
      await manager.close();
    }
  });
});
