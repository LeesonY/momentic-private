import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { summarizeDownloadedFile } from '../dist/download-summary-worker.js';

function zip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, raw] of entries) {
    const filename = Buffer.from(name);
    const content = Buffer.from(raw);
    const compressed = deflateRawSync(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(0, 10);
    header.writeUInt32LE(0, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const localPart = Buffer.concat([header, filename, compressed]);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt32LE(0, 12);
    directory.writeUInt32LE(0, 16);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(content.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(0, 38);
    directory.writeUInt32LE(offset, 42);
    local.push(localPart);
    central.push(Buffer.concat([directory, filename]));
    offset += localPart.length;
  }
  const directoryBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directoryBytes, end]);
}

const xlsx = (
  sharedStrings = '<sst><si><t>姓名</t></si><si><t>状态</t></si><si><t>张三</t></si><si><t>启用</t></si></sst>',
  sheetXml = '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row></sheetData></worksheet>',
) =>
  zip([
    ['[Content_Types].xml', '<Types/>'],
    [
      'xl/workbook.xml',
      '<x:workbook xmlns:x="urn:x" xmlns:r="urn:r"><x:sheets><x:sheet name="Users" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>',
    ],
    [
      'xl/_rels/workbook.xml.rels',
      '<p:Relationships xmlns:p="urn:p"><p:Relationship Id="rId1" Target="worksheets/sheet1.xml"/></p:Relationships>',
    ],
    ['xl/sharedStrings.xml', sharedStrings],
    ['xl/worksheets/sheet1.xml', sheetXml],
  ]);

async function withFiles(files, run) {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), 'localqa-download-summary-'),
  );
  try {
    const paths = {};
    for (const [name, bytes] of Object.entries(files)) {
      const file = path.join(dir, name);
      await writeFile(file, bytes);
      paths[name] = file;
    }
    await run(paths);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('bounded summary recognizes XLSX from its contents and reports sheet shape, headers, and rows', async () => {
  await withFiles({ 'users.xlsx': xlsx() }, async ({ 'users.xlsx': file }) => {
    const summary = await summarizeDownloadedFile(file, 'users.xlsx');
    assert.match(summary, /识别格式：xlsx（扩展名匹配）/u);
    assert.match(summary, /工作表「Users」：2 行（数据行 1），2 列/u);
    assert.match(summary, /表头：\["姓名","状态"\]/u);
    assert.match(summary, /\["张三","启用"\]/u);
  });
});

test('empty XLSX cells keep the following values in their own columns', async () => {
  const file = xlsx(
    '<sst><si><t>姓名</t></si><si/><si><t>状态</t></si></sst>',
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"/><c r="C1" t="s"><v>2</v></c></row><row r="2"/><row r="3"><c r="A3" s="1"/><c r="C3"><v>7</v></c></row></sheetData></worksheet>',
  );
  await withFiles({ 'sparse.xlsx': file }, async ({ 'sparse.xlsx': path }) => {
    const summary = await summarizeDownloadedFile(path, 'sparse.xlsx');
    assert.match(summary, /表头：\["姓名","","状态"\]/u);
    assert.match(summary, /数据：\["","","7"\]/u);
  });
});

test('a sheet with thousands of rows is summarized, not called damaged', async () => {
  const rows = Array.from(
    { length: 3_000 },
    (_, index) =>
      `<row r="${index + 1}">${[
        'A',
        'B',
        'C',
        'D',
        'E',
        'F',
        'G',
        'H',
        'I',
        'J',
      ]
        .map((column) => `<c r="${column}${index + 1}"><v>${index}</v></c>`)
        .join('')}</row>`,
  ).join('');
  const file = xlsx(
    undefined,
    `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
  );
  await withFiles({ 'large.xlsx': file }, async ({ 'large.xlsx': path }) => {
    assert.match(
      await summarizeDownloadedFile(path, 'large.xlsx'),
      /3000 行（数据行 2999），10 列/u,
    );
  });
});

test('a GBK CSV is decoded', async () => {
  // "姓名,状态\n张三,启用\n" in GBK
  const gbk = Buffer.from('d0d5c3fb2cd7b4ccac0ad5c5c8fd2cc6f4d3c30a', 'hex');
  await withFiles({ 'users.csv': gbk }, async ({ 'users.csv': path }) => {
    const summary = await summarizeDownloadedFile(path, 'users.csv');
    assert.match(summary, /\["姓名","状态"\]/u);
    assert.match(summary, /\["张三","启用"\]/u);
  });
});

test('bounded summary extracts DOCX paragraphs and table text without running document content', async () => {
  const docx = zip([
    ['[Content_Types].xml', '<Types/>'],
    [
      'word/document.xml',
      '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>名单</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    ],
  ]);
  await withFiles({ 'report.docx': docx }, async ({ 'report.docx': file }) => {
    const summary = await summarizeDownloadedFile(file, 'report.docx');
    assert.match(summary, /识别格式：docx（扩展名匹配）/u);
    assert.match(summary, /段落开头：\n名单/u);
    assert.match(summary, /表格开头：\n\["姓名","状态"\]/u);
  });
});

test('CSV, TSV, JSON, empty files, and extension/content mismatches are reported truthfully', async () => {
  await withFiles(
    {
      'data.csv': 'name,status\nAlice,active\nBob,inactive\n',
      'data.tsv': 'name\tstatus\nAlice\tactive\n',
      'data.json': '{"total":2,\n"items":[1,2]}',
      'data.xml': '<?xml version="1.0"?><secrets>do not expose</secrets>',
      'empty.csv': Buffer.alloc(0),
      'fake.xlsx': 'a,b\n1,2\n',
    },
    async (files) => {
      const csv = await summarizeDownloadedFile(files['data.csv'], 'data.csv');
      assert.match(csv, /识别格式：csv/u);
      assert.match(csv, /行数（含表头）：3；数据行数：2；列数：2/u);
      assert.match(
        await summarizeDownloadedFile(files['data.tsv'], 'data.tsv'),
        /识别格式：tsv/u,
      );
      assert.match(
        await summarizeDownloadedFile(files['data.json'], 'data.json'),
        /识别格式：json/u,
      );
      const xml = await summarizeDownloadedFile(files['data.xml'], 'data.xml');
      assert.match(xml, /识别格式：xml/u);
      assert.match(xml, /内容未解析：不支持 XML 文档/u);
      assert.doesNotMatch(xml, /do not expose/u);
      assert.match(
        await summarizeDownloadedFile(files['empty.csv'], 'empty.csv'),
        /文件为空；行数：0/u,
      );
      const mismatch = await summarizeDownloadedFile(
        files['fake.xlsx'],
        'fake.xlsx',
      );
      assert.match(mismatch, /扩展名与内容不符：\.xlsx，实际识别为 csv/u);
    },
  );
});

test('PDF is identified but not parsed; oversized files and ZIP bombs fail closed', async () => {
  const bomb = zip([
    ['xl/workbook.xml', Buffer.alloc(8 * 1024 * 1024 + 1, 65)],
  ]);
  await withFiles(
    {
      'document.pdf': Buffer.from('%PDF-1.7\nsecret body'),
      'oversized.csv': Buffer.alloc(10 * 1024 * 1024 + 1, 65),
      'bomb.xlsx': bomb,
    },
    async (files) => {
      assert.match(
        await summarizeDownloadedFile(files['document.pdf'], 'document.pdf'),
        /内容未解析（按要求不解析 PDF）/u,
      );
      assert.doesNotMatch(
        await summarizeDownloadedFile(files['document.pdf'], 'document.pdf'),
        /secret body/u,
      );
      assert.match(
        await summarizeDownloadedFile(files['oversized.csv'], 'oversized.csv'),
        /超过 10 MiB 文件上限/u,
      );
      assert.match(
        await summarizeDownloadedFile(files['bomb.xlsx'], 'bomb.xlsx'),
        /压缩包结构无效或超出上限/u,
      );
    },
  );
});

test('malformed ZIP and XML are reported as damaged, not partially trusted', async () => {
  const corrupt = zip([
    ['xl/workbook.xml', '<workbook><sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships/>'],
  ]);
  await withFiles(
    { 'bad.xlsx': corrupt, 'bad.zip': Buffer.from('PK\x03\x04broken') },
    async (files) => {
      assert.match(
        await summarizeDownloadedFile(files['bad.xlsx'], 'bad.xlsx'),
        /XLSX XML 损坏/u,
      );
      assert.match(
        await summarizeDownloadedFile(files['bad.zip'], 'bad.zip'),
        /压缩包结构无效或超出上限/u,
      );
    },
  );
});

test('summary worker enforces a deadline and never exposes the temp path', async () => {
  await withFiles(
    {
      'large.json': Buffer.from(
        JSON.stringify({ data: 'x'.repeat(2_000_000) }),
      ),
    },
    async ({ 'large.json': file }) => {
      const summary = await summarizeDownloadedFile(file, 'large.json', 1);
      assert.match(summary, /内容解析超时/u);
      assert.equal(summary.includes(file), false);
    },
  );
});
