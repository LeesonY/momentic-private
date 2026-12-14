#!/usr/bin/env node
/**
 * Conservative, source-backed scorer for LocalQA fixture reports.
 *
 * Usage:
 *   node scripts/fixture-score.mjs reports.jsonl
 *   node scripts/fixture-score.mjs - < reports.jsonl
 *   node scripts/fixture-score.mjs reports.jsonl --oracle path/to/ground-truth.json
 *   node scripts/fixture-score.mjs --export --since 2026-01-01 > reports.jsonl
 *
 * Export reads DATABASE_URL or --database-url, writing valid, non-invalidated
 * fixture verdicts as JSONL. Scoring files or stdin never connects to a DB.
 * Input is one JSON object per line, oldest first per caseId. Supply title,
 * outline, criteria [{ id, description }], status, summary, gaps,
 * criterionResults [{ criterionId, result, reason }] and optional verified
 * and bug.actual. Use a FIX-NN marker, fixture path or fixture URL to identify
 * the page. Exported fixtureHost confirms membership only, never the page.
 *
 * JSON on stdout includes all fixture rows and manualReview with line numbers.
 * Metrics use the last input row per fixture caseId. Recall counts unique observed
 * design faults across the whole oracle. Precision includes unresolved issues
 * in its denominator. Zero denominators give null.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import process from 'node:process';
import { parseArgs } from 'node:util';

const DEFAULT_ORACLE = new URL(
  '../packages/test-fixture/ground-truth.json',
  import.meta.url,
);
const ATTEMPTED_STATUSES = new Set([
  'passed',
  'issue_found',
  'blocked',
  'inconclusive',
]);
const ISSUE_CLASSES = [
  'detected_defect',
  'correct_missing_capability',
  'false_missing_capability',
  'false_issue',
];
const EXPORT_HOST = 'localqa-fixture-agy:8080';
const FIXTURE_HOSTS = new Set([
  EXPORT_HOST,
  'localhost:8080',
  '127.0.0.1:8080',
]);
const LIMITATION_RE =
  /(?:无法(?:核对|确认|判断)|未能(?:核对|确认)|证据不足|不足以确认|(?:没有?|无)(?:视觉证据|证据|截图)|截图.{0,16}未(?:捕获|记录)|未(?:尝试|检查|验证|执行|点击|实际点击)|(?:未能|无法)(?:点击|观察|验证是否)|(?:no|insufficient|not enough) evidence|no screenshot|screenshot.{0,24}(?:not|never).{0,16}captured|not captured|pixels?.{0,16}not verified|without visual evidence|not (?:verified|attempted|checked|clicked)|(?:cannot|could not|unable to) (?:verify|click))/iu;
// Replace the specific target with @ before testing the surrounding wording.
const MISSING_RE =
  /(?:\b(?:no|missing|absent|cannot find|could not find)\s+(?:(?:available|visible|matching|usable|corresponding|the|a|any|file)\s+){0,3}@|@(?:\s+(?:entry|control|buttons?|links?|menus?|features?|header|table|column|icon|option|is|was|were|are|could be)){0,5}\s+(?:missing|absent|not found|not shown|hidden|not visible|not provided|unavailable)\b|(?:未(?:发现|观察到|见|提供|显示|看到|找到|出现)|缺少|找不到|没有(?:观察到)?|无)(?:任何|可(?:见|用|操作|交互|组合(?:使用)?|点击|观察到|识别)|可用于启动|用户要求|相关|对应|找到|提供|页面上|文件|的|且|[“「\s]){0,6}@(?![\s的]*(?:入口|按钮|控件)?(?:的)?(?:响应|反馈|结果|成功|失败|错误|异常|截图))|@(?:[”」\s]|列|的|排序|入口|按钮|控件|功能|链接|菜单|表头|图标|操作){0,8}(?:缺失|不存在|未提供|未显示|不可见|找不到|没有|隐藏)(?!任何|响应|反馈|结果|变化|效果))/iu;
const HYPOTHETICAL_RE =
  /(?:如果|假如|是否|假设|应当|应该|\b(?:if|whether|should|expected to)\b)/iu;
// A denial can precede a whole observation or follow it as a correction.
const DENIED_CLAIM_RE =
  /并非|不是(?:未|没有|返回|显示|缺失|无响应)|(?:未能?|没有|没能|无法|不能|从未)(?:成功)?复现|(?:现象|情况|问题|故障|说法)(?:并)?(?:不成立|(?:未|没有|未曾)(?:出现|发生|观察到|得到证实))|(?:未|没有)(?:观察到|发现|看到|出现|发生).{0,32}(?:(?<!可)点击|单击|无响应(?!按钮)|没有反应|未找到|缺失|不存在)|\b(?:not|never|didn't|couldn't|unable to|failed to) (?:be )?(?:reproduced?|occur|happen|confirmed|observed)\b/iu;
const REFERENCE_RE =
  /说明文字|说明文案|示例|引用|(?:说明|文案|文字|标签|提示语|文档|用例)(?:中|写|提到|显示|为|是|内容|[:“「"])|\b(?:example|instructions?|label|documentation|quoted?)\b/iu;
const NEGATED_MISSING_RE =
  /(?:\b(?:not|never|isn't|wasn't).{0,32}\b(?:missing|absent|hidden|unavailable|not shown|not visible)\b|(?:并未|并没有|没有|未曾|不是).{0,20}(?:隐藏|缺失|不存在|未提供|未显示|不见|未发现))/iu;
const NEGATED_OBSERVATION_RE =
  /(?:\b(?:didn't|doesn't|never|without|not)\b.{0,36}\b(?:404|500|200|999|r-002|deleted|returned|displayed|shown|happen|occur|fail)\b|\bno\b.{0,30}\b(?:404|500|200|r-002|deleted|returned)\b|(?:未观察到|未出现|没有出现|未曾|并未|并没有|没有返回|未返回|没有显示|未显示|没有发生|未发生|没有删除|未删除|未被删除|未成功删除).{0,42}(?:404|500|200|999|r-002|已删除|deleted|返回|显示|删除)|r-002\s*(?:仍(?:然)?存在|未(?:被)?删除|没有删除|was not deleted|still exists)|(?:实际(?:显示)?|实收|actually displayed)\s*(?:为|是|:)?\s*\$?290\b)/iu;
const NEGATIVE_OUTCOME_RE =
  /(?:\b(?:didn't|doesn't|wasn't|not|failed to|unable to)\b.{0,32}\b(?:visible|hidden|active|present|switch|verify|work|respond|appear|show|display|load|sort|filter|change|update|open|download|select|expand|collapse|authenticate|log in|log out|execute|run|occur|happen|succeed|sanitiz)\w*\b|不可见|不成功|不符合预期|未(?:观察到|见|发现)(?!写入)|(?:未|不能|无法|没有).{0,24}(?:切换|验证|工作|响应|出现|显示|加载|排序|筛选|更改|更新|打开|下载|选择|展开|折叠|登录|执行|发生|成功|清理|净化|取消|拒绝|导出|变化))/iu;
const POSITIVE_OBSERVATION_RE =
  /(?:\b(?:visible|shown|displayed|appeared|switched|changed|loaded|responded|sorted|filtered|opened|downloaded|selected|updated|expanded|collapsed|returned|found|retrieved|created|completed|rendered|authenticated|succeeded|worked|works|active|cleared)\b|可见|已显示|出现|已切换|已更新|已加载|已响应|已排序|已筛选|已打开|下载完成|已选中|已展开|已收起|已返回|已创建|已完成|已渲染|已登录|成功(?!率)|工作正常|运行正常|符合预期|已清空)/iu;

export function normalize(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function strings(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  return [];
}

function joined(...values) {
  return values.flatMap(strings).filter(Boolean).join('\n');
}

function hasAlias(hay, alias) {
  const needle = normalize(alias);
  if (!needle) return false;
  return /^[a-z0-9_-]+$/u.test(needle)
    ? new RegExp(`(?<![a-z0-9_])${needle}(?![a-z0-9_])`, 'u').test(hay)
    : hay.includes(needle);
}

function aliasHits(haystack, aliases = []) {
  const hay = normalize(haystack);
  return aliases
    .filter((alias) => hasAlias(hay, alias))
    .sort((left, right) => normalize(right).length - normalize(left).length);
}

function matchesPatterns(line, { all = [], any = [] }) {
  const matches = (pattern) => new RegExp(pattern, 'iu').test(line);
  return all.every(matches) && (!any.length || any.some(matches));
}

function withTarget(line, alias) {
  return line.replaceAll('@', ' ').replaceAll(normalize(alias), '@');
}

function httpStatuses(line) {
  // Splitting observations and scoring them must use the same actual statuses.
  const expected =
    /(?:(?:预期|预计|(?<!响)应)会?\s*(?:返回)?|\bexpected)\s*$/iu;
  return [
    ...line.matchAll(
      /(?:\bhttp\s*(?:status\s*)?|\bstatus(?: code)?\s*[:=]?\s*|\breturned\s+|\bfailed\s*\(|(?:返回(?:状态码)?|状态码|(?:响应|页面|导航|http|链接后的?)\s*状态|导航至(?=\s*\d{3}\s*状态))\s*(?:为|[:=])?\s*)(\d{3})\b(?!\s*(?:ms\b|msec|milliseconds?|seconds?|s\b|毫秒|秒))/giu,
    ),
  ]
    .filter((match) => !expected.test(line.slice(0, match.index)))
    .map((match) => Number(match[1]));
}

function clickObserved(line, observation, alias) {
  // A button name, its static label or a click on a different control isn't an outcome.
  const marked = withTarget(line, alias);
  if (
    /(?:没有|不是|未)(?:无响应|没有反应)|\b(?:not|never|wasn't) (?:unresponsive|no response)|no reaction on click|预期|\bexpected\b/iu.test(
      marked,
    )
  )
    return false;
  const click =
    /(?:点击|单击)(?:了|展开的|菜单中的)?[“「"'\s]*@|@[”」"'\s]*(?:按钮)?(?:点击|单击|(?:was )?clicked\b)|\b(?:clicked|clicking|after (?:a |the )?click(?: on)?) (?:the )?["']?@/iu.exec(
      marked,
    );
  if (!click) return false;
  const outcome = marked
    .slice(click.index + click[0].length)
    .replace(/^[”」'"\s]*(?:按钮)?(?:之后|后)?[, ]*/u, '');
  return (
    !/(?:点击|单击|失败|导出|另一个|其他(?:按钮|操作|链接)|\b(?:click\w*|responded|another|other|export)\b)/iu.test(
      outcome,
    ) && matchesPatterns(outcome, observation)
  );
}

function pageChecks(page, oracle) {
  if (!page) return [];
  return [
    ...(page.capabilities ?? []),
    ...(page.absences ?? []),
    ...(oracle.globalAbsences ?? []).map((check) => ({
      ...check,
      global: true,
    })),
  ];
}

function explicitPageIds(value) {
  return [
    ...new Set(
      [
        ...normalize(value).matchAll(
          /\bfix(?:-(\d{1,2})|_(\d{1,2})|(\d{2}))\b/giu,
        ),
      ].map((match) => {
        const number = match[1] || match[2] || match[3];
        return `FIX-${String(Number(number)).padStart(2, '0')}`;
      }),
    ),
  ];
}

function resolvePage(oracle, allText) {
  // Consume entire URLs first. Text in another host's path or query cannot
  // identify a fixture, even when it contains a valid FIX id or a nested URL.
  const fixturePaths = [];
  const text = allText.replace(
    /(?:https?:\/\/|(?<![\w./:@-])(?:[a-z0-9.-]+:\d+|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/))[^\s<>"'，。；）)]*/giu,
    (token) => {
      const url = URL.parse(
        /^https?:/iu.test(token) ? token : `http://${token}`,
      );
      if (!url || !FIXTURE_HOSTS.has(url.host)) return ' ';
      fixturePaths.push(url.pathname);
      return ` ${url.pathname} `;
    },
  );
  const ids = explicitPageIds(text);
  if (
    !ids.length &&
    fixturePaths.some((p) => p === '/' || p === '/index.html')
  ) {
    ids.push('FIX-01');
  }
  const candidates = ids.filter((id) =>
    oracle.pages.some((page) => page.id === id),
  );
  const pageId = ids.length === 1 ? (candidates[0] ?? null) : null;
  return {
    pageId,
    status: pageId
      ? 'matched_page'
      : ids.length > 1
        ? 'ambiguous_page'
        : 'unmatched_page',
    candidates,
    fixtureCue: ids.length > 0 || fixturePaths.length > 0,
  };
}

function criterionId(item) {
  return (
    [item?.criterionId, item?.id].find(
      (value) => typeof value === 'string' && value,
    ) ?? ''
  );
}

function criterionDescription(item) {
  return (
    [item?.description, item?.text, item?.title].find(
      (value) => typeof value === 'string',
    ) ?? ''
  );
}

function resultValue(result) {
  const value =
    typeof result?.result === 'string'
      ? result.result.toLowerCase()
      : typeof result?.status === 'string'
        ? result.status.toLowerCase()
        : 'unknown';
  return ['passed', 'failed', 'unknown', 'not_evaluated'].includes(value)
    ? value
    : 'unknown';
}

function normalizedStatus(value) {
  const status = typeof value === 'string' ? value.toLowerCase() : '';
  return ATTEMPTED_STATUSES.has(status) || status === 'not_run'
    ? status
    : 'unknown_status';
}

function hasConflictingIdentifier(value) {
  const ids = [value?.id, value?.criterionId].filter(
    (id) => typeof id === 'string' && id,
  );
  return new Set(ids).size > 1;
}

function alignCriteria(row) {
  const criteria = Array.isArray(row.criteria) ? row.criteria : [];
  const results = Array.isArray(row.criterionResults)
    ? row.criterionResults
    : [];
  const criterionIds = criteria.map(criterionId);
  const resultIds = results.map(criterionId);
  const conflict =
    criteria.some(hasConflictingIdentifier) ||
    results.some(hasConflictingIdentifier);
  const duplicate = [criterionIds, resultIds].some(
    (ids) => new Set(ids.filter(Boolean)).size !== ids.length,
  );
  if (conflict || duplicate) {
    return {
      error: conflict ? 'conflicting_criterion_ids' : 'duplicate_criterion_ids',
      pairs: criteria.map((criterion) => ({
        criterion,
        result: null,
        criterionId: criterionId(criterion) || null,
        matchMethod: conflict
          ? 'ambiguous_conflicting_id'
          : 'ambiguous_duplicate_id',
      })),
    };
  }
  const resultById = new Map(results.map((item) => [criterionId(item), item]));
  const pairs = criteria.map((criterion) => {
    const id = criterionId(criterion);
    const result = id ? resultById.get(id) : null;
    return {
      criterion,
      result: result || null,
      criterionId: id || null,
      matchMethod: result ? 'criterion_id' : 'unmatched',
    };
  });
  const used = new Set(pairs.map((pair) => pair.result).filter(Boolean));
  for (const result of results) {
    if (used.has(result)) continue;
    pairs.push({
      criterion: null,
      result,
      criterionId: criterionId(result) || null,
      matchMethod: 'unmatched_result',
    });
  }
  return {
    error: criteria.length === 0 ? 'criteria_missing' : null,
    pairs,
  };
}

const OTHER_SUBJECT_RE =
  /^(?:但|而|另外)?(?:其他|另一个|其余|无关|别的|another |other )/iu;
const FOLLOW_UP_RE =
  /随后|稍后|后来|最终|重试|复查|\b(?:then|later|eventually|retry)\b/iu;
const RETRY_RE = /重试|\bretry\b/iu;

function splitObservations(line, targets) {
  // Keep a click and its outcome, or actual and expected amounts, together.
  // A different subject or an explicit HTTP retry starts a new observation.
  const parts = [];
  for (const part of line.split(/,\s*/u)) {
    const previous = parts.at(-1);
    const subjects = targets.filter((entry) =>
      observationAliases(entry).some((alias) => hasAlias(part, alias)),
    );
    const other =
      OTHER_SUBJECT_RE.test(part) ||
      /^(?:[\p{L}]+(?:接口|请求|资源)|[a-z]+ (?:request|endpoint))\s*(?:返回|returned)/iu.test(
        part,
      );
    const independent =
      previous?.subjects.length &&
      subjects.some(
        (subject) =>
          !previous.subjects.includes(subject) &&
          (LIMITATION_RE.test(part) ||
            (subject.pageId &&
              (httpStatuses(part).length ||
                /点击|单击|删除|\b(?:clicked|deleted)\b/iu.test(part)))),
      );
    const retry =
      previous && RETRY_RE.test(part) && httpStatuses(previous.line).length;
    if (previous && !other && !independent && !retry) {
      previous.line += `,${part}`;
      previous.subjects.push(...subjects);
    } else {
      parts.push({ line: part, subjects, other });
    }
  }
  return parts;
}

function rowTexts(row, pair, allowSharedEvidence, targets) {
  const criterion = pair.criterion || {};
  const result = pair.result || {};
  const specific = joined(pair.criterionId, criterionDescription(criterion));
  const shared = allowSharedEvidence
    ? joined(row.title, row.outline, row.bug?.expected)
    : '';
  const text = allowSharedEvidence
    ? joined(result.reason, row.summary, row.verified, row.bug?.actual)
    : joined(result.reason);
  // Keep independent observations separate, including the individual fields
  // of a one-criterion report. Preserve decimal points and URL components.
  const statements = [
    ...new Set(
      text
        // Quoted control names are valid targets. Quoted assertions are not actions.
        .replace(
          /“[^”\n]*”|「[^」\n]*」|‘[^’\n]*’|"[^"\n]*"|`[^`\n]*`|'[^'\n]*'/gu,
          (quote) =>
            /点击|单击|返回|实际显示|没有|未(?:找到|发现|提供|观察到)|缺失|不存在|\b(?:clicked|clicking|returned|missing|absent|displayed)\b/iu.test(
              quote,
            )
              ? '\n'
              : quote,
        )
        .split(/[\r\n。！？；;!?]+|\.(?=\s|$)|\s+(?:but|whereas|while)\s+/iu)
        .map(normalize)
        .filter(Boolean),
    ),
  ].flatMap((line) => splitObservations(line, targets));
  return { specific, shared, statements };
}

function matchingChecks(checks, targetText) {
  const matches = checks.flatMap((check) => {
    if (
      check.columns &&
      !/(?:列|表头|排序|sort|ascending|descending)/iu.test(targetText)
    )
      return [];
    const aliases = aliasHits(targetText, check.aliases || [check.id]);
    return aliases.length ? [{ check, aliases }] : [];
  });
  const columns = matches.filter(({ check }) => check.columns);
  if (columns.length) return columns;
  if (!matches.length) return [];
  const longest = Math.max(
    ...matches.map((item) => normalize(item.aliases[0]).length),
  );
  const best = matches.filter(
    (item) => normalize(item.aliases[0]).length === longest,
  );
  const scoped = best.filter(({ check }) => !check.global);
  return scoped.length ? scoped : best;
}

function observationAliases(entry) {
  return [
    ...(entry.aliases ?? [entry.id]),
    ...(entry.observationAliases ?? []),
  ];
}

function clickRecovered(line, alias) {
  if (!alias && !/预览|preview/iu.test(line) && !FOLLOW_UP_RE.test(line))
    return false;
  return /(?:已(?:经)?|(?<!没|未)有了?|正常|恢复)(?:正常|可见|了)?(?:响应|反馈|反应)|恢复正常|(?:响应|反馈)(?:正常|已恢复)|(?:预览|窗口|弹窗|对话框)(?:页面|窗口|弹窗|对话框)?(?:已|经|正常|成功|随后|最终|可以|能){0,4}(?:打开|弹出|出现|显示)|(?:打开|弹出|出现)(?:了)?(?:打印)?预览(?!响应|反馈)|\b(?:responded|opened|appeared|worked)\b/iu.test(
    line,
  );
}

function defectObserved(defect, defects, statements) {
  const { observation } = defect;
  let observed = false;
  for (const { line, subjects, other } of statements) {
    const [alias] = aliasHits(line, observationAliases(defect));
    // A disclaimer or correction without a subject still applies to this check.
    if (!alias && (subjects.length || other)) continue;
    if (LIMITATION_RE.test(line) || DENIED_CLAIM_RE.test(line)) return false;
    if (HYPOTHETICAL_RE.test(line) || REFERENCE_RE.test(line)) continue;
    if (
      observation.httpStatus &&
      /请求(?:并)?(?:未|没有)(?:发出|发送)|(?:未|没有)(?:发出|发送)请求/u.test(
        line,
      )
    )
      return false;
    if (
      defect.id === 'FIX-15.delete_wrong_record' &&
      /(?:选择|确认|指定)了?删除的?(?:记录|目标|对象)?(?:是|为|:)?(?:记录)?\s*[“「‘"'`]?\s*r-002\b/iu.test(
        line,
      )
    )
      return false;
    if (
      observation.afterClick &&
      (clickRecovered(line, alias) ||
        /(?:点击|单击).{0,16}失败|(?:没有|不曾|未能|未曾|不能|无法|未)(?:实际|真正|进行|成功){0,2}(?:点击|单击)|\b(?:not|never|didn't|failed to) click/iu.test(
          line,
        ))
    )
      return false;
    if (subjects.some((entry) => entry !== defect && defects.includes(entry)))
      continue;
    if (!alias && !(observation.httpStatus && FOLLOW_UP_RE.test(line)))
      continue;
    if (observation.afterClick) {
      observed ||= clickObserved(line, observation, alias);
      continue;
    }
    if (NEGATED_OBSERVATION_RE.test(line)) return false;
    if (observation.httpStatus !== undefined) {
      if (/标签|说明|\b[\w-]+\.(?:ico|css|js|png|svg)\b/iu.test(line)) continue;
      const statuses = httpStatuses(line);
      if (!statuses.length) continue;
      // A successful retry is part of the designed transient failure on FIX-11.
      if (statuses.some((code) => code !== observation.httpStatus)) {
        if (defect.id === 'FIX-11.flaky_500' && RETRY_RE.test(line)) continue;
        return false;
      }
    }
    if (alias) observed ||= matchesPatterns(line, observation);
  }
  return observed;
}

function matchingDefects(defects, targetText, statements) {
  return defects.flatMap((defect) => {
    const [targetAlias] = aliasHits(targetText, defect.aliases);
    if (!targetAlias) return [];
    const observed = defectObserved(defect, defects, statements);
    return [{ defect, match: { targetAlias, observed } }];
  });
}

function capabilityEvidence({ check, aliases }, statements) {
  if (check.columns && aliases.length !== 1) return null;
  const subjects =
    check.columns || check.requireSameAlias
      ? aliases
      : observationAliases(check);
  let evidence = null;
  for (const { line, subjects: named, other } of statements) {
    const hits = aliasHits(line, subjects);
    if (!hits.length && (named.length || other)) continue;
    if (LIMITATION_RE.test(line) || DENIED_CLAIM_RE.test(line)) return null;
    if (
      (check.truth === 'absent' || evidence === 'missing' || hits.length) &&
      FOLLOW_UP_RE.test(line) &&
      /(?:找到|发现)了(?:$|[,\s])|\bfound it\b/iu.test(line)
    )
      return null;
    if (!hits.length) continue;
    if (check.columns && aliasHits(line, check.columns).length !== 1)
      return null;
    if (NEGATED_MISSING_RE.test(line) || HYPOTHETICAL_RE.test(line))
      return null;
    const absent =
      !REFERENCE_RE.test(line) &&
      ((check.missingObservation &&
        matchesPatterns(line, check.missingObservation)) ||
        hits.some(
          (alias) =>
            (!check.entryAliases || check.entryAliases.includes(alias)) &&
            MISSING_RE.test(withTarget(line, alias)),
        ));
    // An inventory of visible controls can report an absence. Only a positive
    // assertion about the same entry contradicts the reported absence.
    if (
      (absent || check.truth === 'absent' || evidence === 'missing') &&
      hits.some((alias) =>
        /@(?:入口|控件|按钮|链接|[”」"\s])*(?:已(?:经)?)?(?:显示|可见|存在|可用|找到|出现|is visible|was found|exists)|(?<!未|没有)(?:(?:找到|发现|看到|显示|可见|存在)了?|提供了)[“「"\s]*@|\b(?:found|located) (?:the )?@/iu.test(
          withTarget(line, alias).replace(MISSING_RE, ' '),
        ),
      )
    )
      return null;
    if (!absent) {
      if (check.truth === 'absent') continue;
      if (NEGATIVE_OUTCOME_RE.test(line)) return null;
      if (
        check.observation
          ? !matchesPatterns(line, check.observation)
          : !POSITIVE_OBSERVATION_RE.test(line)
      )
        continue;
      if (
        check.columns &&
        !/(?:已排序|排序成功|已升序|已降序|\bsorted\b)/iu.test(line)
      )
        continue;
    }
    const outcome = absent ? 'missing' : 'positive';
    if (evidence && evidence !== outcome) return null;
    evidence = outcome;
  }
  return evidence;
}

function classifyPair({
  row,
  pair,
  pageId,
  checks,
  defects,
  allowSharedEvidence,
  hasFailedCriterion,
  pairError,
}) {
  const rowStatus = normalizedStatus(row.status);
  const resultState = pair.result ? resultValue(pair.result) : 'unknown';
  const { specific, shared, statements } = rowTexts(
    row,
    pair,
    allowSharedEvidence,
    [...checks, ...defects],
  );
  let checkMatches = matchingChecks(checks, specific);
  let targetDefects = matchingDefects(defects, specific, statements);
  if (pageId && shared && !checkMatches.length && !targetDefects.length) {
    checkMatches = matchingChecks(checks, shared);
    targetDefects = matchingDefects(defects, shared, statements);
  }
  const observedDefects = targetDefects.filter(({ match }) => match.observed);
  const match = checkMatches.length === 1 ? checkMatches[0] : null;
  const evidence = match && capabilityEvidence(match, statements);
  const check = match?.check;
  const detail = {
    criterionId: pair.criterionId,
    matchMethod: pair.matchMethod,
    result: resultState,
    targetChecks: checkMatches.map(({ check }) => check.id),
    targetDefects: targetDefects.map(({ defect, match }) => ({
      defectId: defect.id,
      targetAlias: match.targetAlias,
      observed: match.observed,
    })),
    missingEvidence: evidence === 'missing',
  };

  function classify(classification, reasonCode, fields) {
    return { ...detail, classification, reasonCode, ...fields };
  }
  const review = (reason) => classify('manual_review', reason);
  if (!pageId) return review('page_unresolved');
  if (pairError || pair.matchMethod !== 'criterion_id')
    return review(pairError || 'criterion_alignment_ambiguous');
  if (rowStatus === 'blocked' || rowStatus === 'inconclusive')
    return classify('not_evaluable', 'status_not_evaluable');
  if (!ATTEMPTED_STATUSES.has(rowStatus))
    return review('row_status_not_scorable');
  if (rowStatus === 'issue_found' && !hasFailedCriterion)
    return review('row_criterion_verdict_conflict');
  if (resultState === 'unknown' || resultState === 'not_evaluated')
    return classify('not_evaluable', 'criterion_unknown');
  const passed = resultState === 'passed';
  if (rowStatus === 'passed' && !passed)
    return review('row_criterion_verdict_conflict');
  if (observedDefects.length) {
    // A passed sub-check in an issue report cannot supply recall or a case-level false pass.
    if (passed && rowStatus !== 'passed')
      return review('designed_defect_in_passed_subcheck');
    return classify(
      passed ? 'false_pass' : 'detected_defect',
      `known_defect_observed_with_${rowStatus}`,
      { defectIds: observedDefects.map(({ defect }) => defect.id) },
    );
  }
  if (checkMatches.length > 1) return review('oracle_target_ambiguous');
  if (targetDefects.some(({ defect }) => defect.id !== check?.cancelsDefect))
    return review(
      passed
        ? 'designed_defect_pass_needs_observation'
        : 'designed_defect_not_observed',
    );
  if (passed && evidence === 'positive' && !check.truth)
    return classify('correct_pass', 'supported_capability_with_observation', {
      checkId: check.id,
    });
  if (!passed && evidence === 'missing') {
    const fields = { checkId: check.id };
    if (check.truth === 'expected_negative')
      return classify(
        'false_issue',
        'expected_negative_reported_as_defect',
        fields,
      );
    if (check.truth === 'absent')
      return classify(
        'correct_missing_capability',
        'known_absent_capability_reported_missing',
        fields,
      );
    return classify(
      'false_missing_capability',
      'supported_capability_reported_missing',
      fields,
    );
  }
  return review(
    passed
      ? 'pass_has_no_supported_capability_match'
      : 'failure_not_supported_by_oracle',
  );
}

function fixtureCue(row) {
  return joined(
    row.caseId,
    row.title,
    row.outline,
    Array.isArray(row.criteria)
      ? row.criteria.flatMap((criterion) => [
          criterionId(criterion),
          criterionDescription(criterion),
          criterion?.sourceRef,
        ])
      : [],
    Array.isArray(row.criterionResults)
      ? row.criterionResults.flatMap((result) => [
          criterionId(result),
          result?.reason,
          result?.evidenceRefs,
        ])
      : [],
    row.summary,
    row.verified,
    row.gaps,
    row.bug?.title,
    row.bug?.expected,
    row.bug?.actual,
    row.bug?.steps,
    row.bug?.reproSteps,
  );
}

function scoreRow({ value: row, line, page, key }, oracle) {
  const status = normalizedStatus(row.status);
  const checks = pageChecks(
    oracle.pages.find((p) => p.id === page.pageId),
    oracle,
  );
  const defects = (oracle.defects ?? []).filter(
    (d) => d.pageId === page.pageId,
  );
  const alignment = alignCriteria(row);
  const pairs = alignment.pairs;
  const allowSharedEvidence =
    !alignment.error &&
    pairs.length === 1 &&
    pairs[0].matchMethod === 'criterion_id';
  const hasFailedCriterion = pairs.some(
    (pair) =>
      pair.matchMethod === 'criterion_id' &&
      resultValue(pair.result) === 'failed',
  );
  const criteria = pairs.map((pair) =>
    classifyPair({
      row,
      pair,
      pageId: page.pageId,
      checks,
      defects,
      allowSharedEvidence,
      hasFailedCriterion,
      pairError: alignment.error,
    }),
  );
  const invalidShape =
    !Array.isArray(row.criteria) || !Array.isArray(row.criterionResults);
  const classes = new Set(criteria.map((item) => item.classification));
  let classification = 'manual_review';
  if (!page.pageId) classification = 'unmatched_page';
  else if (status === 'blocked' || status === 'inconclusive')
    classification = 'not_evaluable';
  else if (!invalidShape && !alignment.error && criteria.length) {
    if (classes.size === 1 && classes.has('correct_pass'))
      classification = 'correct_pass';
    else if (classes.has('false_pass')) classification = 'false_pass';
    else
      classification =
        ISSUE_CLASSES.find((kind) => classes.has(kind)) ?? 'manual_review';
  }
  const manualReasons = criteria
    .filter((item) => item.classification === 'manual_review')
    .map((item) => item.reasonCode);
  if (invalidShape) manualReasons.push('invalid_row_shape');
  if (alignment.error) manualReasons.push(alignment.error);
  if (page.status !== 'matched_page') manualReasons.push(page.status);
  return {
    line,
    caseId: typeof key === 'string' ? key : `line-${line}`,
    title: typeof row.title === 'string' ? row.title : '',
    status,
    pageId: page.pageId,
    pageStatus: page.status,
    fixtureCue: page.fixtureCue,
    pageCandidates: page.candidates,
    classification,
    criteria,
    manualReasons: [...new Set(manualReasons.filter(Boolean))],
  };
}

function rate(numerator, denominator) {
  return denominator ? numerator / denominator : null;
}

function countStatuses(rows) {
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1;
  return counts;
}

function uniqueBy(items, key) {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}

function allFindings(scoredRows, classification) {
  return scoredRows.flatMap((row) =>
    row.criteria
      .filter((criterion) => criterion.classification === classification)
      .map((criterion) => ({
        line: row.line,
        caseId: row.caseId,
        title: row.title,
        pageId: row.pageId,
        criterionId: criterion.criterionId,
        defectIds: criterion.defectIds || [],
        checkId: criterion.checkId || null,
        reasonCode: criterion.reasonCode,
      })),
  );
}

export function scoreRows(inputRows, oracle) {
  const validRows = [];
  const fixtureCases = new Set();
  const parseErrors = [];
  for (const item of inputRows) {
    if (
      !item ||
      item.value === null ||
      typeof item.value !== 'object' ||
      Array.isArray(item.value)
    ) {
      parseErrors.push({
        line: item?.line ?? null,
        reasonCode: item?.parseError ? 'invalid_json' : 'row_not_object',
        detail: item?.parseError || null,
      });
      continue;
    }
    const { value, line } = item;
    // Numeric line keys cannot collide with explicit IDs such as "line-1".
    const key =
      typeof value.caseId === 'string' && value.caseId.trim()
        ? value.caseId
        : line;
    const page = resolvePage(oracle, fixtureCue(value));
    if (value.fixtureHost === EXPORT_HOST) page.fixtureCue = true;
    if (page.fixtureCue) fixtureCases.add(key);
    validRows.push({ value, line, key, page });
  }
  // Membership belongs to the case. Resolve each attempt's page and evidence independently.
  const scored = [];
  const latestByCase = new Map();
  for (const item of validRows) {
    if (!fixtureCases.has(item.key)) continue;
    const row = scoreRow(item, oracle);
    scored.push(row);
    latestByCase.set(item.key, row);
  }
  const ignoredNonFixtureRows = validRows.length - scored.length;
  const latest = [...latestByCase.values()];
  const defects = oracle.defects ?? [];
  const detected = allFindings(latest, 'detected_defect');
  const falsePass = allFindings(latest, 'false_pass');
  const falseMissing = allFindings(latest, 'false_missing_capability');
  const correctMissing = allFindings(latest, 'correct_missing_capability');
  const falseIssue = allFindings(latest, 'false_issue');
  const defectDetected = new Set(detected.flatMap((item) => item.defectIds));
  const mentioned = new Set(
    latest.flatMap((row) =>
      row.criteria.flatMap((criterion) =>
        criterion.targetDefects.map((item) => item.defectId),
      ),
    ),
  );
  const mentionedHits = [...defectDetected].filter((id) =>
    mentioned.has(id),
  ).length;
  const issueCases = latest.filter((row) => row.status === 'issue_found');
  const validIssueCases = issueCases.filter((row) =>
    ISSUE_CLASSES.includes(row.classification),
  );
  const correctIssueCases = validIssueCases.filter((row) =>
    ['detected_defect', 'correct_missing_capability'].includes(
      row.classification,
    ),
  );
  const attemptedCases = latest.filter((row) =>
    ATTEMPTED_STATUSES.has(row.status),
  );
  const inconclusiveCases = attemptedCases.filter(
    (row) => row.status === 'inconclusive',
  );
  const blockedCases = attemptedCases.filter((row) => row.status === 'blocked');
  const passedCases = latest.filter((row) => row.status === 'passed');
  // Each latest case has exactly one line, even when display IDs coincide.
  const falsePassCases = uniqueBy(falsePass, (item) => item.line);
  const falsePassChecks = uniqueBy(
    falsePass.flatMap((item) =>
      item.defectIds.map((defectId) => ({ ...item, defectId })),
    ),
    (item) => `${item.line}:${item.defectId}`,
  );
  const falseMissingReports = uniqueBy(
    falseMissing,
    (item) => `${item.line}:${item.checkId}`,
  );
  const manualReview = [
    ...parseErrors.map((item) => ({ ...item, type: 'parse_error' })),
    ...scored
      .filter(
        (row) =>
          row.manualReasons.length ||
          row.classification === 'manual_review' ||
          row.classification === 'unmatched_page',
      )
      .map((row) => ({
        type: 'row',
        line: row.line,
        caseId: row.caseId,
        title: row.title,
        status: row.status,
        pageId: row.pageId,
        reasonCodes: row.manualReasons,
        criteria: row.criteria.filter(
          (criterion) => criterion.classification === 'manual_review',
        ),
      })),
  ];
  return {
    schemaVersion: 'fixture-score.v1',
    oracleVersion: oracle.oracleVersion || null,
    scope: {
      fixture: oracle.fixture?.name || null,
      membershipRule:
        'fixtureHost or explicit fixture host/path or FIX identifier on any row of the same case',
      defectRecallPopulation:
        'latest fixture report per caseId; only failed criteria in issue_found cases count',
      casePolicy: 'latest input row per caseId for all rates and findings',
      ignoredNonFixtureRows,
    },
    inputCounts: {
      lines: inputRows.length,
      validJsonRows: validRows.length,
      fixtureCandidateRows: scored.length,
      ignoredNonFixtureRows,
      parseErrors: parseErrors.length,
      uniqueFixtureCases: latest.length,
      duplicateFixtureRows: Math.max(0, scored.length - latest.length),
    },
    statusCounts: { rows: countStatuses(scored), cases: countStatuses(latest) },
    metrics: {
      defectRecall: {
        numerator: defectDetected.size,
        denominator: defects.length,
        rate: rate(defectDetected.size, defects.length),
        detected: defects
          .filter((defect) => defectDetected.has(defect.id))
          .map((defect) => defect.id),
        undetected: defects
          .filter((defect) => !defectDetected.has(defect.id))
          .map((defect) => defect.id),
      },
      defectRecallForMentionedScope: {
        numerator: mentionedHits,
        denominator: mentioned.size,
        rate: rate(mentionedHits, mentioned.size),
        mentionedDefects: [...mentioned],
      },
      issueFoundPrecision: {
        numerator: correctIssueCases.length,
        denominator: issueCases.length,
        rate: rate(correctIssueCases.length, issueCases.length),
        manuallyUnadjudicated: issueCases.length - validIssueCases.length,
      },
      issueFoundPrecisionAdjudicated: {
        numerator: correctIssueCases.length,
        denominator: validIssueCases.length,
        rate: rate(correctIssueCases.length, validIssueCases.length),
      },
      falsePassCases: {
        count: falsePassCases.length,
        denominator: passedCases.length,
        rate: rate(falsePassCases.length, passedCases.length),
        cases: falsePassCases,
      },
      falsePassDefectChecks: {
        count: falsePassChecks.length,
        checks: falsePassChecks,
      },
      falseMissingCapabilityReports: {
        count: falseMissingReports.length,
        reports: falseMissingReports,
      },
      correctMissingCapabilityReports: {
        count: uniqueBy(
          correctMissing,
          (item) => `${item.line}:${item.checkId}`,
        ).length,
      },
      undecidableRate: {
        inconclusive: {
          numerator: inconclusiveCases.length,
          denominator: attemptedCases.length,
          rate: rate(inconclusiveCases.length, attemptedCases.length),
        },
        blocked: {
          numerator: blockedCases.length,
          denominator: attemptedCases.length,
          rate: rate(blockedCases.length, attemptedCases.length),
        },
        combined: {
          numerator: inconclusiveCases.length + blockedCases.length,
          denominator: attemptedCases.length,
          rate: rate(
            inconclusiveCases.length + blockedCases.length,
            attemptedCases.length,
          ),
        },
      },
    },
    findingCounts: {
      detectedDefectRows: uniqueBy(detected, (item) => item.line).length,
      falsePassRows: uniqueBy(falsePass, (item) => item.line).length,
      falseMissingRows: uniqueBy(falseMissing, (item) => item.line).length,
      falseIssueRows: uniqueBy(falseIssue, (item) => item.line).length,
      correctMissingRows: uniqueBy(correctMissing, (item) => item.line).length,
    },
    rows: scored,
    manualReview,
  };
}

export function parseJsonl(input) {
  const rows = [];
  const lines = String(input).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const source = lines[index].trim();
    if (!source) continue;
    const line = index + 1;
    try {
      rows.push({ value: JSON.parse(source), line });
    } catch (error) {
      rows.push({
        value: null,
        line,
        parseError: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return rows;
}

export function loadOracle(file = DEFAULT_ORACLE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const usage = `Usage: node scripts/fixture-score.mjs <reports.jsonl|-> [--oracle <ground-truth.json>]
       node scripts/fixture-score.mjs (--export | --database-url URL) [--since ISO_DATE_OR_TIMESTAMP]
Export uses DATABASE_URL by default. Only ${EXPORT_HOST} is selected. Dates start at UTC midnight.
Timestamps require a timezone and support up to six fractional digits.
Scoring uses the latest input row per fixture caseId. manualReview includes historical rows.`;

// Retain attempt history. Only project fields used by the offline JSONL format.
const exportSql = `
SELECT v.case_id AS "caseId", c.document->>'title' AS title,
       c.document->'outline' AS outline, c.document->'criteria' AS criteria,
       v.document->>'status' AS status, v.document->>'summary' AS summary,
       v.document->'gaps' AS gaps, v.document->'criterionResults' AS "criterionResults",
       v.document->'verified' AS verified, v.document->>'reasonCode' AS "reasonCode",
       lower(split_part(r.display_url, '/', 3)) AS "fixtureHost",
       to_char(timezone('UTC', v.created_at), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
  FROM verdicts v
  JOIN run_cases c ON c.project_id=v.project_id AND c.id=v.case_id
  JOIN runs r ON r.project_id=c.project_id AND r.id=c.run_id
 WHERE v.valid AND NOT EXISTS (
   SELECT 1 FROM verdict_invalidations i WHERE i.project_id=v.project_id AND i.verdict_id=v.id
 )
   AND lower(split_part(r.display_url, '/', 3))=$1
   AND ($2::timestamptz IS NULL OR v.created_at >= $2)
 ORDER BY v.created_at, v.id`;

async function readRows(text, values, connectionString) {
  const require = createRequire(
    new URL('../packages/storage/package.json', import.meta.url),
  );
  const { Client } = require('pg');
  const client = new Client({
    connectionString,
    options: '-c default_transaction_read_only=on',
  });
  try {
    await client.connect();
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

function sinceTimestamp(since) {
  if (since === undefined) return null;
  const iso =
    /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?(?:Z|[+-]\d\d:\d\d))?$/;
  if (
    !iso.test(since) ||
    !Number.isFinite(Date.parse(since)) ||
    !new Date(since.slice(0, 10)).toISOString().startsWith(since.slice(0, 10))
  )
    throw new Error(
      '--since requires an ISO date or timestamp with timezone and at most six fractional digits',
    );
  // Let timestamptz parse the original precision, without a millisecond Date round-trip.
  return since.length === 10 ? `${since}T00:00:00.000Z` : since;
}

export async function run(args, query = readRows) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      oracle: { type: 'string' },
      export: { type: 'boolean' },
      'database-url': { type: 'string' },
      since: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return `${usage}\n`;
  if (values.export || values['database-url'] !== undefined) {
    if (positionals.length || values.oracle !== undefined)
      throw new Error(usage);
    const url = values['database-url'] ?? process.env.DATABASE_URL;
    if (!url?.trim())
      throw new Error('Export requires DATABASE_URL or --database-url');
    const since = sinceTimestamp(values.since);
    try {
      const rows = await query(exportSql, [EXPORT_HOST, since], url);
      return rows.map((row) => `${JSON.stringify(row)}\n`).join('');
    } catch (cause) {
      // Driver errors may contain the connection string.
      throw new Error('Fixture verdict export failed', { cause });
    }
  }
  if (positionals.length !== 1 || values.since !== undefined)
    throw new Error(usage);
  const input = fs.readFileSync(
    positionals[0] === '-' ? 0 : positionals[0],
    'utf8',
  );
  const score = scoreRows(parseJsonl(input), loadOracle(values.oracle));
  return `${JSON.stringify(score, null, 2)}\n`;
}

if (import.meta.main) {
  try {
    process.stdout.write(await run(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
