import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { getApiValidator } from '@localqa/contracts';
import { HttpApiClient } from '../src/api/client.ts';

const findingId = '00000000-0000-4000-8000-000000000101';
const modelProfileId = '00000000-0000-4000-8000-000000000202';

test('generated retest client preserves legacy body omission and sends an optional selected model', async () => {
  const previousFetch = globalThis.fetch;
  const requests = [];
  try {
    globalThis.fetch = async (url, options) => {
      requests.push({ url, options });
      return new Response(null, { status: 204 });
    };
    const client = new HttpApiClient('/offline');

    await client.retestFinding(findingId);
    await client.retestFinding(findingId, modelProfileId);

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, `/offline/findings/${findingId}/retest`);
    assert.equal(requests[0].options.method, 'POST');
    assert.equal(requests[0].options.body, undefined);
    assert.equal(requests[1].url, `/offline/findings/${findingId}/retest`);
    assert.equal(requests[1].options.method, 'POST');
    assert.deepEqual(JSON.parse(requests[1].options.body), { modelProfileId });
    assert.equal(
      requests[1].options.headers.get('Content-Type'),
      'application/json',
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('optional request body accepts omission or a valid profile UUID, and rejects invalid IDs', () => {
  const validateRequest = getApiValidator('retestFinding', { kind: 'request' });
  assert.equal(validateRequest({}), true);
  assert.equal(validateRequest({ modelProfileId }), true);
  assert.equal(validateRequest({ modelProfileId: 'not-a-uuid' }), false);

  const openapi = JSON.parse(
    readFileSync(
      new URL('../../../docs/contracts/openapi.json', import.meta.url),
      'utf8',
    ),
  );
  const operation = openapi.paths['/api/v1/findings/{findingId}/retest'].post;
  assert.equal(operation.requestBody.required, false);
  assert.equal(
    operation.requestBody.content['application/json'].schema.$ref,
    '#/components/schemas/FindingRetestInput',
  );
  assert.deepEqual(operation.requestBody.content['application/json'].schema, {
    $ref: '#/components/schemas/FindingRetestInput',
  });
});

test('finding retest picker reuses authorized project models and can omit model to keep original binding', () => {
  const section = readFileSync(
    new URL(
      '../src/components/findings/FindingRetestsSection.tsx',
      import.meta.url,
    ),
    'utf8',
  );
  const picker = readFileSync(
    new URL('../src/components/models/ProjectModelPicker.tsx', import.meta.url),
    'utf8',
  );
  const generator = readFileSync(
    new URL('./generateClient.mjs', import.meta.url),
    'utf8',
  );
  assert.match(section, /getRun\(sourceRunId\)/);
  assert.match(
    section,
    /listProjectModels\(\s*sourceRun\.projectId,\s*\{ limit: 100 \},?\s*\)/,
  );
  assert.match(
    section,
    /page\.items\.filter\(\(model\) => model\.status !== 'disabled'\)/,
  );
  assert.match(section, /ProjectModelPicker/);
  assert.match(section, /defaultOptionLabel="沿用原会话模型"/);
  assert.match(section, /onRetest\(selectedModelProfileId\)/);
  assert.match(picker, /model\.status !== 'disabled'/);
  assert.match(picker, /ProjectModelPicker/);
  assert.match(
    generator,
    /retestFinding\(findingId: string, modelProfileId\?: string\)/,
  );
  assert.match(
    generator,
    /modelProfileId\s*\?\s*\{ method: 'POST', body: JSON\.stringify\(\{ modelProfileId \}\) \}/s,
  );
});
