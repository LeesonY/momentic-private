// Live capability probe. Exits before any network call unless the operator
// sets the endpoint, model id, key, and LOCALQA_MODEL_PROBE=allow.
const required = [
  'LOCALQA_MODEL_BASE_URL',
  'LOCALQA_MODEL_API_KEY',
  'LOCALQA_MODEL_ID',
];
const missing = required.filter((name) => !process.env[name]);
const allow = process.env.LOCALQA_MODEL_PROBE === 'allow';
if (!allow || missing.length > 0) {
  process.stdout.write(
    `${JSON.stringify({
      status: 'blocked',
      networkCallMade: false,
      allow,
      missing,
      reason: '待用户提供 HTTPS endpoint、model id 与密钥，并明确允许调用。',
    })}\n`,
  );
  process.exit(0);
}

// This opt-in CLI sends one connectivity check. Only the platform's
// three-stage capability probe may update a profile's readiness.
const base = process.env.LOCALQA_MODEL_BASE_URL.replace(/\/$/, '');
if (!base.startsWith('https://') || !URL.canParse(base)) {
  process.stdout.write(
    `${JSON.stringify({
      status: 'blocked',
      networkCallMade: false,
      reason: '外部 endpoint 必须是 HTTPS。',
    })}\n`,
  );
  process.exit(0);
}

const { isResponsesEndpoint } = await import('../dist/openai-responses.js');
if (isResponsesEndpoint(base)) {
  const { createOpenAIAdapter, unwrapProviderOutput } =
    await import('../dist/index.js');
  const adapter = createOpenAIAdapter(fetch);
  const model = process.env.LOCALQA_MODEL_ID;
  let networkCallMade = false;
  let result;
  try {
    const built = adapter.build({
      endpoint: base,
      model,
      purpose: 'probe',
      tools: [],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '只回复 JSON {"ok":true}' }],
        },
      ],
      maxOutputTokens: 256,
      responseFormat: 'json_object',
      outputSchema: {},
    });
    networkCallMade = true;
    const response = await adapter.send(
      { ...built, model, apiKey: process.env.LOCALQA_MODEL_API_KEY },
      AbortSignal.timeout(120_000),
    );
    let errorCode = response.errorCode;
    if (!errorCode) {
      try {
        if (JSON.parse(unwrapProviderOutput(response.raw))?.ok !== true)
          errorCode = 'VALIDATION_ERROR';
      } catch {
        errorCode = 'VALIDATION_ERROR';
      }
    }
    result = {
      status: errorCode ? 'provider_error' : 'called',
      networkCallMade,
      httpStatus: response.httpStatus,
      errorCode,
    };
  } catch (error) {
    result = {
      status: networkCallMade ? 'provider_error' : 'blocked',
      networkCallMade,
      errorCode: !networkCallMade
        ? 'MODEL_NOT_CONFIGURED'
        : error?.code === 'MODEL_TIMEOUT'
          ? 'MODEL_TIMEOUT'
          : 'SERVICE_UNAVAILABLE',
    };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.status === 'provider_error' ? 1 : 0);
}

const endpoint = base.endsWith('/chat/completions')
  ? base
  : `${base}/chat/completions`;
const response = await fetch(endpoint, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${process.env.LOCALQA_MODEL_API_KEY}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    model: process.env.LOCALQA_MODEL_ID,
    messages: [{ role: 'user', content: '只回复 JSON {"ok":true}' }],
    max_completion_tokens: 16,
    response_format: { type: 'json_object' },
  }),
});
const raw = (await response.text()).slice(0, 2000);
process.stdout.write(
  `${JSON.stringify({
    status: response.ok ? 'called' : 'provider_error',
    networkCallMade: true,
    httpStatus: response.status,
    raw,
  })}\n`,
);
process.exit(response.ok ? 0 : 1);
