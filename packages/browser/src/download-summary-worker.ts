import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import * as threads from 'node:worker_threads';
import { inflateRawSync } from 'node:zlib';

const FILE_LIMIT = 10 * 1024 * 1024;
const SUMMARY_LIMIT = 5_000;
const TIME_LIMIT_MS = 2_500;
const TOTAL_EXPANDED_LIMIT = 24 * 1024 * 1024;
const ENTRY_LIMIT = 8 * 1024 * 1024;
const ENTRIES_LIMIT = 256;
const CELLS_LIMIT = 50_000;
const ROWS_LIMIT = 20_000;
const COLUMNS_LIMIT = 256;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const gb18030 = new TextDecoder('gb18030', { fatal: true });
// A self-closing element (an empty cell, row or paragraph) has no content; an
// opening tag must not match it, or it would swallow its next sibling.
const ROW_XML =
  /<(?:[\w.-]+:)?row\b(?:[^>/]|\/(?!>))*>([\s\S]*?)<\/(?:[\w.-]+:)?row>/g;
const CELL_XML =
  /<(?:[\w.-]+:)?c\b((?:[^>/]|\/(?!>))*)>([\s\S]*?)<\/(?:[\w.-]+:)?c>/g;
const SHEET_XML = /<(?:[\w.-]+:)?sheet\b[^>]*>/g;
const REL_XML = /<(?:[\w.-]+:)?Relationship\b[^>]*>/g;
// Cells refer to shared strings by position, so an empty one still counts.
const SHARED_XML =
  /<(?:[\w.-]+:)?si\b(?:[^>/]|\/(?!>))*(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?si>)/g;
const PARAGRAPH_XML =
  /<(?:[\w.-]+:)?p\b(?:[^>/]|\/(?!>))*>([\s\S]*?)<\/(?:[\w.-]+:)?p>/g;
const TABLE_ROW_XML =
  /<(?:[\w.-]+:)?tr\b(?:[^>/]|\/(?!>))*>([\s\S]*?)<\/(?:[\w.-]+:)?tr>/g;
const TABLE_CELL_XML =
  /<(?:[\w.-]+:)?tc\b(?:[^>/]|\/(?!>))*>([\s\S]*?)<\/(?:[\w.-]+:)?tc>/g;
const BINARY_SIGNATURES: Record<string, string> = {
  '89504e470d0a1a0a': 'png',
  ffd8ff: 'jpeg',
  '424d': 'bmp',
  d0cf11e0a1b11ae1: 'ole',
  '1f8b': 'gzip',
  '52617221': 'rar',
  '377abcaf271c': '7z',
};

type Request = { filePath: string; filename: string };
type Entry = {
  name: string;
  method: number;
  compressed: number;
  expanded: number;
  offset: number;
};

/** Read Playwright's temporary download in a terminable worker; never log bytes. */
export function summarizeDownloadedFile(
  filePath: string,
  filename: string,
  timeoutMs = TIME_LIMIT_MS,
): Promise<string> {
  return new Promise((resolve) => {
    const worker = new threads.Worker(
      new URL('./download-summary-worker.js', import.meta.url),
      {
        workerData: { filePath, filename } satisfies Request,
      },
    );
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker
        .terminate()
        .catch(() => undefined)
        .finally(() => resolve(value));
    };
    const timer = setTimeout(
      () => finish('内容解析超时，内容未解析'),
      Math.min(Math.max(1, timeoutMs), TIME_LIMIT_MS),
    );
    worker.once('message', (value: unknown) =>
      finish(typeof value === 'string' ? value : '内容未解析'),
    );
    worker.once('error', () => finish('内容解析失败，内容未解析'));
    worker.once('exit', (code) => {
      if (!settled && code !== 0) finish('内容解析失败，内容未解析');
    });
  });
}

function clip(value: string, limit: number): string {
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  let omitted = chars.length - limit;
  for (;;) {
    const suffix = `…[省略 ${omitted} 字]`,
      keep = Math.max(0, limit - suffix.length);
    const next = chars.length - keep;
    if (next === omitted) return `${chars.slice(0, keep).join('')}${suffix}`;
    omitted = next;
  }
}

function result(
  name: string,
  size: number,
  format: string,
  detail: string,
): string {
  const ext = path.extname(name).slice(1).toLowerCase();
  const expected = ext === 'xlsm' ? 'xlsx' : ext === 'doc' ? 'docx' : ext;
  const label =
    ext && expected !== format
      ? `扩展名与内容不符：.${ext}，实际识别为 ${format}`
      : `识别格式：${format}${ext ? '（扩展名匹配）' : '（无扩展名）'}`;
  return clip(
    `实际文件名：${name || '未命名文件'}\n字节数：${size}\n${label}\n${detail}`,
    SUMMARY_LIMIT,
  );
}

function text(bytes: Buffer): string | null {
  try {
    return utf8.decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

/** Chinese systems still export CSV as GBK; a NUL byte means binary. */
function plainText(bytes: Buffer): string | null {
  const decoded = text(bytes);
  if (decoded !== null || bytes.includes(0)) return decoded;
  try {
    return gb18030.decode(bytes);
  } catch {
    return null;
  }
}

function decodeXml(value: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
  };
  return value.replace(
    /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (raw, key: string) => {
      const lower = key.toLowerCase(),
        replacement = named[lower];
      if (replacement) return replacement;
      const hex = lower[1] === 'x',
        number = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      return number > 0 && number <= 0x10ffff
        ? String.fromCodePoint(number)
        : raw;
    },
  );
}

function validXml(xml: string): boolean {
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) return false;
  const stack: string[] = [],
    clean = xml.replace(
      /<\?(?:[\s\S]*?)\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g,
      '',
    );
  let count = 0;
  for (const [, raw] of clean.matchAll(/<([^>]+)>/g)) {
    const tag = raw!.trim(),
      close = tag[0] === '/',
      empty = tag.endsWith('/');
    const name = /^\/?([\w:.-]+)/.exec(tag)?.[1];
    if (
      !name ||
      ++count > 1_000_000 ||
      (close ? stack.pop() !== name : !empty && stack.push(name) > 64)
    )
      return false;
  }
  return stack.length === 0;
}

function attrs(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [, key, a, b] of tag.matchAll(
    /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
  ))
    result[key!] = decodeXml(a ?? b ?? '');
  return result;
}

function zipEntries(data: Buffer): Map<string, Entry> | null {
  const u16 = (i: number) => data.readUInt16LE(i),
    u32 = (i: number) => data.readUInt32LE(i);
  const eocd = data.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (eocd < Math.max(0, data.length - 65_557) || eocd + 22 > data.length)
    return null;
  const count = u16(eocd + 10),
    size = u32(eocd + 12),
    start = u32(eocd + 16);
  if (
    u16(eocd + 4) ||
    u16(eocd + 6) ||
    u16(eocd + 8) !== count ||
    count > ENTRIES_LIMIT ||
    count === 0xffff ||
    size === 0xffffffff ||
    start === 0xffffffff ||
    size > 1_048_576 ||
    start + size > eocd
  )
    return null;
  const entries = new Map<string, Entry>();
  let at = start,
    expandedTotal = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > data.length || u32(at) !== 0x02014b50) return null;
    const flags = u16(at + 8),
      method = u16(at + 10),
      compressed = u32(at + 20),
      expanded = u32(at + 24);
    const nl = u16(at + 28),
      el = u16(at + 30),
      cl = u16(at + 32),
      offset = u32(at + 42);
    const end = at + 46 + nl + el + cl;
    if (
      end > data.length ||
      flags & 1 ||
      (method !== 0 && method !== 8) ||
      compressed === 0xffffffff ||
      expanded === 0xffffffff ||
      expanded > ENTRY_LIMIT
    )
      return null;
    let name: string;
    try {
      name = utf8.decode(data.subarray(at + 46, at + 46 + nl));
    } catch {
      return null;
    }
    if (
      !name ||
      name.startsWith('/') ||
      name.includes('\\') ||
      name.split('/').includes('..') ||
      entries.has(name)
    )
      return null;
    expandedTotal += expanded;
    if (expandedTotal > TOTAL_EXPANDED_LIMIT) return null;
    entries.set(name, { name, method, compressed, expanded, offset });
    at = end;
  }
  return at === start + size ? entries : null;
}

function zipEntry(data: Buffer, entry: Entry): Buffer | null {
  const at = entry.offset;
  if (at + 30 > data.length || data.readUInt32LE(at) !== 0x04034b50)
    return null;
  const begin =
      at + 30 + data.readUInt16LE(at + 26) + data.readUInt16LE(at + 28),
    end = begin + entry.compressed;
  if (end > data.length) return null;
  try {
    const input = data.subarray(begin, end),
      output = entry.method
        ? inflateRawSync(input, { maxOutputLength: entry.expanded + 1 })
        : input;
    return output.length === entry.expanded ? output : null;
  } catch {
    return null;
  }
}

function xmlText(xml: string): string {
  return [
    ...xml.matchAll(
      /<(?:[\w.-]+:)?t\b(?:[^>/]|\/(?!>))*>([\s\S]*?)<\/(?:[\w.-]+:)?t>/g,
    ),
  ]
    .map((m) => decodeXml(m[1]!.replace(/<[^>]*>/g, '')))
    .join('');
}

function innerXml(xml: string, name: string): string | null {
  return (
    new RegExp(
      `<(?:(?:[\\w.-]+):)?${name}\\b(?:[^>/]|/(?!>))*>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${name}>`,
    ).exec(xml)?.[1] ?? null
  );
}

function parseXlsx(data: Buffer, entries: Map<string, Entry>): string {
  const wb = entries.get('xl/workbook.xml'),
    rel = entries.get('xl/_rels/workbook.xml.rels');
  const workbook = wb && text(zipEntry(data, wb) ?? Buffer.alloc(0)),
    relationships = rel && text(zipEntry(data, rel) ?? Buffer.alloc(0));
  if (!workbook || !relationships) return 'XLSX 结构损坏，内容未解析';
  if (!validXml(workbook) || !validXml(relationships))
    return 'XLSX XML 损坏，内容未解析';
  const relations = new Map<string, string>();
  for (const [tag] of relationships.matchAll(REL_XML)) {
    const a = attrs(tag);
    if (!a.Id || !a.Target || a.TargetMode === 'External') continue;
    const target = path.posix.normalize(path.posix.join('xl', a.Target));
    if (target.startsWith('xl/') && !target.includes('../'))
      relations.set(a.Id, target);
  }
  const sheets = [...workbook.matchAll(SHEET_XML)]
    .slice(0, 8)
    .map(([tag], i) => {
      const a = attrs(tag!),
        id = Object.entries(a).find(([key]) => key.endsWith(':id'))?.[1];
      return {
        name: a.name ?? `工作表 ${i + 1}`,
        file: id ? relations.get(id) : undefined,
      };
    });
  if (!sheets.length) return 'XLSX 中没有工作表，内容未解析';
  const sharedEntry = entries.get('xl/sharedStrings.xml'),
    sharedXml = sharedEntry
      ? text(zipEntry(data, sharedEntry) ?? Buffer.alloc(0))
      : '';
  if (sharedEntry && (!sharedXml || !validXml(sharedXml)))
    return 'XLSX 共享字符串损坏，内容未解析';
  const shared = sharedXml
    ? [...sharedXml.matchAll(SHARED_XML)]
        .slice(0, CELLS_LIMIT)
        .map(([s]) => xmlText(s!))
    : [];
  const result = ['工作簿摘要：'];
  let totalCells = 0;
  for (const sheet of sheets) {
    if (totalCells >= CELLS_LIMIT) {
      result.push('其余工作表因单元格上限省略');
      break;
    }
    const entry = sheet.file && entries.get(sheet.file),
      xml = entry && text(zipEntry(data, entry) ?? Buffer.alloc(0));
    if (!xml || !validXml(xml)) {
      result.push(`工作表「${sheet.name}」：损坏或关系缺失`);
      continue;
    }
    const rowMatches = [...xml.matchAll(ROW_XML)],
      rows = Math.min(rowMatches.length, ROWS_LIMIT),
      rowLimited = rowMatches.length > ROWS_LIMIT;
    let columns = 0,
      cells = 0,
      limited = rowLimited;
    const samples: string[][] = [];
    for (const [, rowXml] of rowMatches.slice(0, ROWS_LIMIT)) {
      const values: string[] = [];
      for (const [, attr, body] of rowXml!.matchAll(CELL_XML)) {
        if (++cells + totalCells > CELLS_LIMIT) {
          limited = true;
          break;
        }
        const a = attrs(`<c${attr}>`),
          letters = /^[A-Z]+/i.exec(a.r ?? '')?.[0] ?? '';
        const col = [...letters.toUpperCase()].reduce(
          (n, ch) => n * 26 + ch.charCodeAt(0) - 64,
          0,
        );
        if (!col || col > COLUMNS_LIMIT) continue;
        columns = Math.max(columns, col);
        const raw = innerXml(body!, 'v') ?? '',
          inline = innerXml(body!, 'is');
        const value =
          inline !== null
            ? xmlText(inline)
            : decodeXml(raw.replace(/<[^>]*>/g, ''));
        values[col - 1] = clip(
          a.t === 's' ? (shared[Number(value)] ?? '[共享字符串缺失]') : value,
          500,
        );
      }
      if (values.some((v) => v !== undefined) && samples.length < 6)
        samples.push(Array.from(values, (v) => v ?? ''));
      if (cells + totalCells > CELLS_LIMIT) break;
    }
    totalCells += cells;
    result.push(
      `工作表「${sheet.name}」：${rows} 行（数据行 ${Math.max(0, rows - 1)}），${columns} 列${limited ? '；达到解析上限' : ''}`,
    );
    if (samples.length)
      result.push(
        `表头：${JSON.stringify(samples[0])}`,
        ...samples.slice(1).map((r) => `数据：${JSON.stringify(r)}`),
      );
    if (rows > 6) result.push(`其余 ${rows - 6} 行省略`);
  }
  return result.join('\n');
}

function csv(
  text: string,
  delimiter: ',' | '\t',
): {
  rows: string[][];
  count: number;
  columns: number;
  truncated: boolean;
} | null {
  const samples: string[][] = [];
  let row: string[] = [],
    field = '',
    quoted = false,
    afterQuote = false;
  let count = 0,
    columns = 0,
    cells = 0,
    truncated = false;
  const finishField = () => {
    if (++cells > CELLS_LIMIT || field.length > 32_768) truncated = true;
    row.push(clip(field, 500));
    field = '';
  };
  const finishRow = () => {
    finishField();
    if (row.some(Boolean)) {
      count++;
      columns = Math.max(columns, row.length);
      if (samples.length < 6) samples.push(row);
    }
    row = [];
    if (count >= ROWS_LIMIT || count * Math.max(columns, 1) > CELLS_LIMIT)
      truncated = true;
  };
  for (let i = 0; i < text.length && !truncated; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
        afterQuote = true;
      } else field += c;
    } else if (afterQuote) {
      if (c === delimiter) {
        finishField();
        afterQuote = false;
      } else if (c === '\r' || c === '\n') {
        finishRow();
        afterQuote = false;
        if (c === '\r' && text[i + 1] === '\n') i++;
      } else if (c !== ' ' && c !== '\t') return null;
    } else if (c === '"' && !field) quoted = true;
    else if (c === delimiter) finishField();
    else if (c === '\r' || c === '\n') {
      finishRow();
      if (c === '\r' && text[i + 1] === '\n') i++;
    } else field += c;
    if (row.length > COLUMNS_LIMIT) truncated = true;
  }
  if (quoted) return null;
  if (!truncated && (field || row.length)) finishRow();
  return columns > 1 ? { rows: samples, count, columns, truncated } : null;
}

function summarizeText(value: string): { format: string; summary: string } {
  if (!value.trim()) return { format: 'empty', summary: '文件为空；行数：0' };
  const lines = value.split(/\r\n|\n|\r/),
    trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(value);
      return {
        format: 'json',
        summary: `行数：${lines.length}；开头内容：\n${clip(lines.slice(0, 12).join('\n'), 1800)}`,
      };
    } catch {
      /* invalid JSON remains text */
    }
  }
  const first = lines[0] ?? '',
    delimiter =
      (first.match(/\t/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0)
        ? '\t'
        : ',';
  const parsed = csv(value, delimiter);
  if (parsed)
    return {
      format: delimiter === '\t' ? 'tsv' : 'csv',
      summary: `行数（含表头）：${parsed.count}；数据行数：${Math.max(0, parsed.count - 1)}；列数：${parsed.columns}${parsed.truncated ? '；达到解析上限' : ''}；前几行：\n${parsed.rows.map((r) => JSON.stringify(r)).join('\n')}`,
    };
  return {
    format: 'txt',
    summary: `行数：${lines.length}；开头内容：\n${clip(lines.slice(0, 12).join('\n'), 1800)}`,
  };
}

function parseDocx(data: Buffer, entries: Map<string, Entry>): string {
  const entry = entries.get('word/document.xml'),
    xml = entry && text(zipEntry(data, entry) ?? Buffer.alloc(0));
  if (!xml || !validXml(xml)) return 'DOCX 文档损坏，内容未解析';
  const paragraphs = [...xml.matchAll(PARAGRAPH_XML)]
      .map((m) => xmlText(m[1]!))
      .filter(Boolean),
    rows = [...xml.matchAll(TABLE_ROW_XML)];
  const tables = rows
    .slice(0, 6)
    .map(([, row]) =>
      [...row!.matchAll(TABLE_CELL_XML)].map((m) => xmlText(m[1]!)),
    );
  return [
    `段落数：${paragraphs.length}；表格行数：${rows.length}`,
    ...(paragraphs.length
      ? [`段落开头：\n${clip(paragraphs.slice(0, 8).join('\n'), 1800)}`]
      : []),
    ...(tables.length
      ? [`表格开头：\n${tables.map((r) => JSON.stringify(r)).join('\n')}`]
      : []),
  ].join('\n');
}

function boundedRead(filePath: string): {
  size: number;
  data: Buffer | null;
  regular: boolean;
} {
  const fd = openSync(filePath, 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { size: info.size, data: null, regular: false };
    if (info.size > FILE_LIMIT)
      return { size: info.size, data: null, regular: true };
    if (!info.size) return { size: 0, data: Buffer.alloc(0), regular: true };
    const buffer = Buffer.alloc(FILE_LIMIT + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(
        fd,
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!count) break;
      offset += count;
    }
    return { size: offset, data: buffer.subarray(0, offset), regular: true };
  } finally {
    closeSync(fd);
  }
}

function binaryFormat(data: Buffer): string | null {
  const hex = data.subarray(0, 8).toString('hex');
  for (let n = 8; n > 0; n--) {
    const type = BINARY_SIGNATURES[hex.slice(0, n * 2)];
    if (type) return type;
  }
  const head = data.subarray(0, 12).toString('ascii');
  if (/^GIF8[79]a/.test(head)) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  return null;
}

function parse(request: Request): string {
  const { size, data, regular } = boundedRead(request.filePath),
    name = request.filename;
  if (!regular) return `实际文件名：${name}\n内容未解析：不是普通文件`;
  if (size > FILE_LIMIT)
    return result(name, size, '未知', '内容未解析：超过 10 MiB 文件上限');
  if (!size) return result(name, 0, 'empty', '文件为空；行数：0');
  if (!data) return result(name, size, '未知', '内容未解析：读取失败');
  let format: string, detail: string;
  const binary = binaryFormat(data);
  if (data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]))) {
    const entries = zipEntries(data);
    if (!entries)
      return result(
        name,
        data.length,
        '损坏 ZIP',
        '内容未解析：压缩包结构无效或超出上限',
      );
    if (entries.has('xl/workbook.xml'))
      [format, detail] = ['xlsx', parseXlsx(data, entries)];
    else if (entries.has('word/document.xml'))
      [format, detail] = ['docx', parseDocx(data, entries)];
    else [format, detail] = ['zip', '内容未解析：不支持该压缩/容器格式'];
  } else if (data.subarray(0, 5).toString('ascii') === '%PDF-')
    [format, detail] = ['pdf', '内容未解析（按要求不解析 PDF）'];
  else if (binary) {
    format = binary;
    detail = ['gzip', 'rar', '7z'].includes(binary)
      ? '内容未解析：不解压通用压缩文件'
      : binary === 'ole'
        ? '内容未解析：不支持旧版 Office/复合文档格式'
        : '内容未解析：不支持该二进制格式';
  } else {
    const decoded = plainText(data);
    if (decoded === null)
      [format, detail] = ['binary', '内容未解析：不是 UTF-8 或 GBK 文本'];
    else if (/^<\?xml\b/i.test(decoded.trimStart()))
      [format, detail] = ['xml', '内容未解析：不支持 XML 文档'];
    else if (/^(?:<!doctype\s+html\b|<html\b)/i.test(decoded.trimStart()))
      [format, detail] = ['html', '内容未解析：不支持 HTML 文档'];
    else {
      const parsed = summarizeText(decoded);
      [format, detail] = [parsed.format, parsed.summary];
    }
  }
  return result(name, data.length, format, detail);
}

if (!threads.isMainThread && threads.parentPort) {
  try {
    threads.parentPort.postMessage(parse(threads.workerData as Request));
  } catch {
    threads.parentPort.postMessage('内容解析失败，内容未解析');
  }
}
