// The decision schema requires `note` so the model is instructed to annotate
// every action (the activity list shows it), but an annotation must never cost a
// repair round or discard an otherwise valid decision: the gateway fills
// `note: null` before validating. Everything else stays as strict as before.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAnthropicAdapter,
  createGateway,
  createOpenAIAdapter,
  unwrapProviderOutput,
} from '../dist/index.js';
import { DECISION_SCHEMA } from '../../agents/dist/index.js';

const id = 'f4111111-1111-4111-8111-111111111111';
const taskId = 'f4222222-2222-4222-8222-222222222222';
const profile = {
  id,
  version: 1,
  name: 'private local fixture',
  endpoint: 'https://fixture-model.invalid',
  configuredModelId: 'MiniMax-M3',
  kind: 'anthropic_messages',
  dataBoundary: 'external',
  capabilities: {
    structuredOutput: false,
    nativeTools: false,
    imageInput: false,
  },
  responseFormat: 'json_object',
  status: 'untested',
  encryptedApiKey: 'dummy-test-secret',
  approvedFallbackIds: [],
};

const decisionCall = (outputSchema) => ({
  taskId,
  profileId: id,
  contextVersion: 1,
  role: 'executor',
  promptVersion: 'note',
  purpose: 'decide',
  approvedImageIds: [],
  messages: [
    {
      role: 'user',
      content: [{ type: 'text', text: 'Return the next decision' }],
    },
  ],
  toolSchemas: [],
  maxInputTokens: 12000,
  maxOutputTokens: 400,
  timeoutMs: 5000,
  outputSchema,
});

function envelope(text) {
  return new Response(
    JSON.stringify({
      type: 'message',
      model: 'MiniMax-M3',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }],
      usage: { input_tokens: 57, output_tokens: 40 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function fixture(responses) {
  let calls = 0;
  const sent = [];
  const adapter = createAnthropicAdapter(async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return responses[Math.min(calls++, responses.length - 1)]();
  });
  return {
    gateway: createGateway({
      profiles: [profile],
      decryptKey: () => 'never-echo-test-key',
      adapter,
    }),
    calls: () => calls,
    sent,
  };
}

test('the decision schema asks for a note and allows a null one', () => {
  assert.deepEqual(DECISION_SCHEMA.required, ['toolCalls', 'done', 'note']);
  assert.deepEqual(DECISION_SCHEMA.properties.note.type, ['string', 'null']);
  // No maxLength: a long note is truncated before persistence, not rejected.
  assert.equal(DECISION_SCHEMA.properties.note.maxLength, undefined);
});

test('a decision without a note executes instead of being repaired or dropped', async () => {
  const h = fixture([() => envelope('{"done":false,"toolCalls":[]}')]);
  const out = await h.gateway.generateDecision(decisionCall(DECISION_SCHEMA));
  assert.equal(out.requestResult, 'ok');
  assert.equal(out.errorCode, null);
  assert.equal(out.repairCount, 0, 'no repair round for a missing annotation');
  assert.equal(h.calls(), 1);
  assert.deepEqual(out.data, { done: false, toolCalls: [], note: null });
});

test('a written note is kept as the model sent it', async () => {
  const h = fixture([
    () =>
      envelope(
        '{"done":false,"toolCalls":[],"note":"打开登录页，先确认表单是否渲染"}',
      ),
  ]);
  const out = await h.gateway.generateDecision(decisionCall(DECISION_SCHEMA));
  assert.equal(out.requestResult, 'ok');
  assert.equal(
    out.data.note,
    '打开登录页，先确认表单是否渲染',
    'the annotation reaches the step record',
  );
});

test('an empty note is filled too, and other schema breaches receive bounded decision repairs', async () => {
  const empty = fixture([
    () => envelope('{"done":true,"toolCalls":[],"note":null}'),
  ]);
  const kept = await empty.gateway.generateDecision(
    decisionCall(DECISION_SCHEMA),
  );
  assert.equal(kept.requestResult, 'ok');
  assert.equal(kept.data.note, null);
  assert.equal(empty.calls(), 1);

  // Without `done` the decision is still invalid: one repair, then malformed.
  const h = fixture([
    () => envelope('{"toolCalls":[]}'),
    () => envelope('{"toolCalls":[]}'),
  ]);
  const out = await h.gateway.generateDecision(decisionCall(DECISION_SCHEMA));
  assert.equal(out.requestResult, 'malformed');
  assert.equal(out.errorCode, 'VALIDATION_ERROR');
  assert.equal(out.validationFailureKind, 'schema_mismatch');
  assert.equal(out.repairCount, 2);
  assert.equal(h.calls(), 3);
  // The rewrite instruction names the note, or the model would omit it again.
  const repair = JSON.stringify(h.sent.at(-1));
  assert.match(repair, /note/);
  assert.match(repair, /一句话说明这一步做什么/);
});

test('a schema without a note requirement is untouched', async () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['done', 'toolCalls'],
    properties: {
      done: { type: 'boolean' },
      toolCalls: { type: 'array' },
    },
  };
  const h = fixture([() => envelope('{"done":true,"toolCalls":[]}')]);
  const out = await h.gateway.generateDecision(decisionCall(schema));
  assert.equal(out.requestResult, 'ok');
  assert.equal('note' in out.data, false, 'nothing is invented');
});

function nativeToolEnvelope(content) {
  return JSON.stringify({
    model: 'fixture-native-tools',
    choices: [
      {
        message: {
          role: 'assistant',
          content,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'observe',
                arguments: JSON.stringify({ pageId: taskId }),
              },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 40, completion_tokens: 20 },
  });
}

test('native tool_calls unwrap preserves plain Chinese/English text and safely slices long plain text', () => {
  const zh = JSON.parse(
    unwrapProviderOutput(nativeToolEnvelope('  先查看延迟页面按钮状态  ')),
  );
  assert.equal(zh.note, '先查看延迟页面按钮状态');

  const en = JSON.parse(
    unwrapProviderOutput(
      nativeToolEnvelope('  Inspect the delayed table after clicking search  '),
    ),
  );
  assert.equal(en.note, 'Inspect the delayed table after clicking search');

  const longPlain = `  ${'A'.repeat(1350)}  `;
  const clipped = JSON.parse(
    unwrapProviderOutput(nativeToolEnvelope(longPlain)),
  );
  assert.equal(clipped.note, 'A'.repeat(1000));

  for (const empty of [null, '', '   \n\t  ']) {
    const out = JSON.parse(unwrapProviderOutput(nativeToolEnvelope(empty)));
    assert.equal('note' in out, false);
  }
});

test('native tool_calls unwrap parses full JSON content before slicing to prevent raw JSON leaking into note', () => {
  // Short JSON with string note (reproduces P21 issue #9 payload).
  const shortJson = JSON.stringify({
    done: false,
    note: '  先查看延迟页面并检查筛选结果  ',
    toolCalls: [{ name: 'click', args: { target: { nodeId: 'main_node_1' } } }],
  });
  const shortOut = JSON.parse(
    unwrapProviderOutput(nativeToolEnvelope(shortJson)),
  );
  assert.equal(shortOut.note, '先查看延迟页面并检查筛选结果');

  // >1000 char valid JSON where `note` appears after offset 1000.
  const longJsonWithNote = JSON.stringify({
    done: false,
    toolCalls: [
      {
        name: 'type_text',
        args: { text: 'x'.repeat(1400) },
      },
    ],
    note: '超长JSON末尾里的真实中文说明',
  });
  assert.ok(longJsonWithNote.length > 1000);
  const longNoteOut = JSON.parse(
    unwrapProviderOutput(nativeToolEnvelope(longJsonWithNote)),
  );
  assert.equal(longNoteOut.note, '超长JSON末尾里的真实中文说明');

  // >1000 char `note` value inside JSON is still safely bounded to 1000 chars.
  const longNoteValue = JSON.stringify({
    done: false,
    note: `  ${'说'.repeat(1200)}  `,
    toolCalls: [],
  });
  const longValueOut = JSON.parse(
    unwrapProviderOutput(nativeToolEnvelope(longNoteValue)),
  );
  assert.equal(longValueOut.note, '说'.repeat(1000));

  // Valid JSON without `note` (both short and >1000 chars) yields no note (never raw JSON).
  for (const payload of [
    JSON.stringify({ done: false, toolCalls: [{ name: 'observe', args: {} }] }),
    JSON.stringify({
      done: false,
      padding: 'p'.repeat(1400),
      toolCalls: [{ name: 'observe', args: {} }],
    }),
  ]) {
    const out = JSON.parse(unwrapProviderOutput(nativeToolEnvelope(payload)));
    assert.equal('note' in out, false);
  }

  // Valid JSON with empty/whitespace/non-string `note` yields no note.
  for (const badNote of ['', '   ', null, 123, true, { text: 'x' }, ['x']]) {
    const out = JSON.parse(
      unwrapProviderOutput(
        nativeToolEnvelope(
          JSON.stringify({ done: false, note: badNote, toolCalls: [] }),
        ),
      ),
    );
    assert.equal('note' in out, false);
  }
});

test('native tool_calls unwrap keeps trimmed safe slice when brace-prefixed text is not valid JSON', () => {
  const shortText = '  {模板变量提示} 准备点击查询按钮  ';
  const shortOut = JSON.parse(
    unwrapProviderOutput(nativeToolEnvelope(shortText)),
  );
  assert.equal(shortOut.note, '{模板变量提示} 准备点击查询按钮');

  const longInvalid = `{不是合法JSON：${'字'.repeat(1200)}`;
  const longOut = JSON.parse(
    unwrapProviderOutput(nativeToolEnvelope(longInvalid)),
  );
  assert.equal(longOut.note, longInvalid.slice(0, 1000));
});

test('native_tools gateway (non-streaming and streaming) extracts JSON note or null cleanly for DECISION_SCHEMA', async () => {
  const nativeProfile = {
    ...profile,
    kind: 'openai_compatible',
    responseFormat: 'native_tools',
    status: 'ready',
    capabilities: {
      structuredOutput: false,
      nativeTools: true,
      imageInput: false,
    },
  };

  // Non-streaming: >1000 char JSON without note -> note: null (never raw JSON).
  const noNotePayload = JSON.stringify({
    done: false,
    padding: 'z'.repeat(1300),
    toolCalls: [{ name: 'observe', args: { pageId: taskId } }],
  });
  const nonStreamGateway = createGateway({
    profiles: [nativeProfile],
    decryptKey: () => 'never-echo-test-key',
    adapter: createOpenAIAdapter(
      async () =>
        new Response(nativeToolEnvelope(noNotePayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  });
  const nonStreamOut = await nonStreamGateway.generateDecision(
    decisionCall(DECISION_SCHEMA),
  );
  assert.equal(nonStreamOut.requestResult, 'ok');
  assert.equal(nonStreamOut.data.note, null);
  assert.equal(nonStreamOut.data.toolCalls.length, 1);

  // Streaming SSE: JSON with note -> unwrapped string note.
  const jsonContent = JSON.stringify({
    done: false,
    note: '流式原生工具调用里提取的中文备注',
    toolCalls: [{ name: 'observe', args: { pageId: taskId } }],
  });
  const encoder = new TextEncoder();
  const sseChunks = [
    `data: ${JSON.stringify({
      model: 'fixture-native-tools',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: jsonContent.slice(0, 20) },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      model: 'fixture-native-tools',
      choices: [
        {
          index: 0,
          delta: {
            content: jsonContent.slice(20),
            tool_calls: [
              {
                index: 0,
                id: 'call_stream_1',
                type: 'function',
                function: {
                  name: 'observe',
                  arguments: JSON.stringify({ pageId: taskId }),
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 15 },
    })}\n\n`,
    'data: [DONE]\n\n',
  ];
  const streamGateway = createGateway({
    profiles: [nativeProfile],
    decryptKey: () => 'never-echo-test-key',
    adapter: createOpenAIAdapter(
      async () =>
        new Response(
          new globalThis.ReadableStream({
            start(controller) {
              for (const chunk of sseChunks)
                controller.enqueue(encoder.encode(chunk));
              controller.close();
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          },
        ),
      { stream: true },
    ),
  });
  const streamOut = await streamGateway.generateDecision(
    decisionCall(DECISION_SCHEMA),
  );
  assert.equal(streamOut.requestResult, 'ok');
  assert.equal(streamOut.data.note, '流式原生工具调用里提取的中文备注');
  assert.equal(streamOut.data.toolCalls.length, 1);
});
