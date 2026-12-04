// Group-bot reminders: address checks, signing, sending.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  finishedReminder,
  questionReminder,
  robotRequest,
  sendReminder,
  sessionLink,
  webhookProblem,
} from '../dist/notify.js';

const WECOM = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k1';
const DING = 'https://oapi.dingtalk.com/robot/send?access_token=t1';
const FEISHU = 'https://open.feishu.cn/open-apis/bot/v2/hook/h1';
const reminder = {
  title: '标题',
  lines: ['第一行'],
  link: 'http://192.168.111.66:8390/#/workbench?runId=r1',
};

test('only a robot address of the chosen channel is accepted', () => {
  assert.equal(webhookProblem('wecom', WECOM), null);
  assert.equal(webhookProblem('dingtalk', DING), null);
  assert.equal(webhookProblem('feishu', FEISHU), null);
  assert.equal(
    webhookProblem(
      'feishu',
      'https://open.larksuite.com/open-apis/bot/v2/hook/x',
    ),
    null,
  );
  assert.match(webhookProblem('wecom', DING), /不是企业微信机器人的地址/);
  assert.match(
    webhookProblem('wecom', 'http://qyapi.weixin.qq.com/x'),
    /https/,
  );
  assert.match(
    webhookProblem('dingtalk', 'https://evil.example/robot'),
    /钉钉/,
  );
  assert.match(webhookProblem('feishu', 'not a url'), /格式/);
  assert.match(
    webhookProblem(
      'wecom',
      'https://qyapi.weixin.qq.com:8443/cgi-bin/webhook/send?key=k',
    ),
    /端口/,
  );
});

test('DingTalk and Feishu requests are signed as their docs say', () => {
  const now = 1764833400000;
  const ding = robotRequest('dingtalk', DING, 'SECret', reminder, now);
  const url = new URL(ding.url);
  assert.equal(url.searchParams.get('timestamp'), String(now));
  assert.equal(
    url.searchParams.get('sign'),
    createHmac('sha256', 'SECret').update(`${now}\nSECret`).digest('base64'),
  );
  assert.equal(ding.body.msgtype, 'markdown');
  const feishu = robotRequest('feishu', FEISHU, 'SECret', reminder, now);
  const ts = Math.floor(now / 1000);
  assert.equal(feishu.body.timestamp, String(ts));
  assert.equal(
    feishu.body.sign,
    createHmac('sha256', `${ts}\nSECret`).update('').digest('base64'),
  );
  assert.match(feishu.body.content.text, /标题\n第一行\nhttp:/);
  const wecom = robotRequest('wecom', WECOM, null, reminder, now);
  assert.equal(wecom.url, WECOM);
  assert.match(wecom.body.markdown.content, /\[打开会话\]\(http:/);
  // No secret: DingTalk URL unchanged, Feishu body unsigned.
  assert.equal(robotRequest('dingtalk', DING, null, reminder).url, DING);
  assert.equal(
    'sign' in robotRequest('feishu', FEISHU, null, reminder).body,
    false,
  );
});

test('a reminder is sent once; refusals and outages come back as messages, never thrown', async () => {
  const calls = [];
  const ok = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
  };
  assert.deepEqual(await sendReminder('wecom', WECOM, null, reminder, ok), {
    ok: true,
    message: '已发送到企业微信群。',
  });
  assert.equal(calls.length, 1);
  const leaky = async () =>
    new Response(
      JSON.stringify({
        errcode: 93000,
        errmsg: 'invalid webhook url, key=AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      }),
    );
  const scrubbed = await sendReminder('wecom', WECOM, null, reminder, leaky);
  assert.doesNotMatch(scrubbed.message, /AbCdEfGhIjKlMnOpQrStUvWxYz012345/);
  assert.match(scrubbed.message, /invalid webhook url, \*\*\*/);
  const refused = async () =>
    new Response(JSON.stringify({ code: 19021, msg: 'sign match fail' }));
  const result = await sendReminder('feishu', FEISHU, 'x', reminder, refused);
  assert.equal(result.ok, false);
  assert.match(result.message, /飞书拒绝了消息.*19021.*sign match fail/);
  assert.doesNotMatch(result.message, /hook\/h1/);
  const down = async () => {
    throw new TypeError('fetch failed');
  };
  assert.deepEqual(await sendReminder('dingtalk', DING, null, reminder, down), {
    ok: false,
    message: '连不上钉钉，请检查服务器能否访问外网。',
  });
  // A bad address is never fetched.
  let fetched = false;
  await sendReminder(
    'wecom',
    'https://evil.example/x',
    null,
    reminder,
    async () => {
      fetched = true;
      return new Response('{}');
    },
  );
  assert.equal(fetched, false);
});

test('reminder text names the session, its result and the question', () => {
  const finished = finishedReminder({
    title: '研判规则冒烟',
    status: 'completed',
    stats: { cases: 12, passed: 9, issues: 2, blocked: 1, findings: 3 },
    link: sessionLink('http://192.168.111.66:8390/', 'r1'),
  });
  assert.equal(finished.title, 'LocalQA 会话已完成：研判规则冒烟');
  assert.deepEqual(finished.lines, [
    '用例 12 条：通过 9，有问题 2，受阻 1',
    '发现问题 3 个',
  ]);
  assert.equal(
    finished.link,
    'http://192.168.111.66:8390/#/workbench?runId=r1',
  );
  const asked = questionReminder({
    title: null,
    prompt: '用哪个账号测审批？',
    options: ['admin', 'auditor'],
    link: null,
  });
  assert.equal(asked.title, 'LocalQA 会话需要你回答：未命名会话');
  assert.deepEqual(asked.lines, [
    '问题：用哪个账号测审批？',
    '可选：admin / auditor',
  ]);
  assert.equal(sessionLink(undefined, 'r1'), null);
});
