import assert from 'node:assert/strict';
import test from 'node:test';
import { distinctGaps } from '../dist/index.js';

test('a gap restated with other spacing or punctuation is kept once, first wording first', () => {
  assert.deepEqual(
    distinctGaps([
      '查询提交被策略拦截，筛选未验证。',
      '分页目标未定位',
      '查询提交被策略拦截 筛选未验证',
      'Query  blocked!',
      'query blocked',
      '   ',
    ]),
    ['查询提交被策略拦截，筛选未验证。', '分页目标未定位', 'Query  blocked!'],
  );
});

test('each gap is bounded by the report contract and secrets are redacted', () => {
  const [long, secret] = distinctGaps([
    'x'.repeat(2500),
    '登录失败 密码: hunter2',
  ]);
  assert.equal(long.length, 2000);
  assert.ok(!secret.includes('hunter2'));
});
