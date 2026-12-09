import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isRetryableProviderTransportError,
  providerTransportError,
} from '../dist/index.js';

const activeSignal = () => new AbortController().signal;
const causedByCode = (code) =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(code), { code }),
  });

test('pre-response connect timeouts are retryable service-unavailable errors', () => {
  for (const code of [
    'UND_ERR_CONNECT_TIMEOUT',
    'ERR_TLS_HANDSHAKE_TIMEOUT',
    'ETIMEDOUT',
  ]) {
    const mapped = providerTransportError(
      causedByCode(code),
      activeSignal(),
      false,
    );
    assert.equal(mapped.code, 'SERVICE_UNAVAILABLE', code);
    assert.equal(mapped.retryableTransport, true, code);
    assert.equal(isRetryableProviderTransportError(mapped), true, code);
  }
});

test('timeouts after a response are not classified as retryable connection timeouts', () => {
  for (const code of [
    'UND_ERR_CONNECT_TIMEOUT',
    'ERR_TLS_HANDSHAKE_TIMEOUT',
    'ETIMEDOUT',
  ]) {
    const mapped = providerTransportError(
      causedByCode(code),
      activeSignal(),
      true,
    );
    assert.equal(mapped.code, 'MODEL_TIMEOUT', code);
    assert.equal('retryableTransport' in mapped, false, code);
    assert.equal(isRetryableProviderTransportError(mapped), false, code);
  }
});

test('caller, body and header timeouts and aborts remain MODEL_TIMEOUT', () => {
  for (const code of [
    'MODEL_TIMEOUT',
    'ECONNABORTED',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
  ]) {
    const error =
      code === 'MODEL_TIMEOUT'
        ? Object.assign(new Error(code), { code })
        : causedByCode(code);
    const mapped = providerTransportError(error, activeSignal(), false);
    assert.equal(mapped.code, 'MODEL_TIMEOUT', code);
    assert.equal(isRetryableProviderTransportError(mapped), false, code);
  }

  const controller = new AbortController();
  controller.abort();
  const mappedAbort = providerTransportError(
    causedByCode('ETIMEDOUT'),
    controller.signal,
    false,
  );
  assert.equal(mappedAbort.code, 'MODEL_TIMEOUT');
  assert.equal(isRetryableProviderTransportError(mappedAbort), false);

  const abortError = Object.assign(new Error('aborted'), {
    name: 'AbortError',
  });
  const mappedAbortError = providerTransportError(
    abortError,
    activeSignal(),
    false,
  );
  assert.equal(mappedAbortError.code, 'MODEL_TIMEOUT');
  assert.equal(isRetryableProviderTransportError(mappedAbortError), false);
});

test('the existing connection-error allowlist remains retryable', () => {
  const mapped = providerTransportError(
    causedByCode('ECONNRESET'),
    activeSignal(),
    false,
  );
  assert.equal(mapped.code, 'SERVICE_UNAVAILABLE');
  assert.equal(mapped.retryableTransport, true);
  assert.equal(isRetryableProviderTransportError(mapped), true);
});
