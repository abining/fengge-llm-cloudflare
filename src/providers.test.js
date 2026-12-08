import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatProvider, createTtsProvider, ProviderError } from './providers/index.js';

const encoder = new TextEncoder();
const messages = [{ role: 'user', content: 'Hello' }];
const chatEnv = overrides => ({ CHAT_PROVIDER: 'openai-compatible', MODEL_BASE_URL: 'https://provider.invalid/v1', MODEL_API_KEY: 'test-key-never-real', MODEL_NAME: 'test-model', ...overrides });
const ttsEnv = overrides => ({ TTS_PROVIDER: 'openai-compatible', TTS_BASE_URL: 'https://provider.invalid/v1', TTS_API_KEY: 'test-key-never-real', TTS_MODEL: 'test-tts', TTS_VOICE: 'authorized-test-voice', TTS_VOICE_AUTHORIZED: 'true', ...overrides });
const delta = text => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`;
const finished = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const streamResponse = (text, { split = false, onCancel = () => {} } = {}) => {
  const bytes = encoder.encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      if (split) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      else controller.enqueue(bytes);
      controller.close();
    },
    cancel: onCancel
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
};
async function collect(iterator) {
  const chunks = [];
  for await (const chunk of iterator) chunks.push(chunk);
  return chunks.join('');
}
function rejectsCode(code) {
  return error => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, code);
    assert.ok(!JSON.stringify({ message: error.message, ...error }).includes('test-key-never-real'));
    return true;
  };
}
const stalledResponse = (contentType, cancel) => new Response(new ReadableStream({ cancel }), { headers: { 'content-type': contentType } });

test('chat is disabled by default and rejects unknown providers without network calls', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; throw new Error('Unexpected fetch'); };
  await assert.rejects(collect(createChatProvider({}, { fetchImpl }).stream(messages)), rejectsCode('CHAT_DISABLED'));
  await assert.rejects(collect(createChatProvider(chatEnv({ CHAT_PROVIDER: 'imaginary' }), { fetchImpl }).stream(messages)), rejectsCode('PROVIDER_CONFIGURATION'));
  assert.equal(calls, 0);
});

test('chat sends runtime configuration and strips unrelated message properties', async () => {
  const env = chatEnv();
  const provider = createChatProvider(env, { fetchImpl: async (url, init) => {
    assert.equal(url, 'https://provider.invalid/v1/chat/completions');
    assert.equal(init.headers.authorization, 'Bearer changed-at-runtime');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(init.body), { model: 'test-model', stream: true, max_tokens: 2048, messages });
    return streamResponse(delta('Hello') + finished);
  } });
  env.MODEL_API_KEY = 'changed-at-runtime';
  assert.equal(await collect(provider.stream([{ ...messages[0], private: 'exclude' }])), 'Hello');
});

test('chat handles UTF-8 and CRLF split byte by byte, comments and usage events', async () => {
  const source = ': heartbeat\n\ndata: {"choices":[],"usage":{"total_tokens":4}}\n\n' + delta('你😀') + delta('好') + finished;
  const provider = createChatProvider(chatEnv(), { fetchImpl: async () => streamResponse(source.replace(/\n/g, '\r\n'), { split: true }) });
  assert.equal(await collect(provider.stream(messages)), '你😀好');
});

test('chat accepts CR-only line endings and multiline data events', async () => {
  const source = 'event: message\rdata: {"choices":\rdata: [{"index":0,"delta":{"content":"hello"}}]}\r\rdata: [DONE]\r\r';
  const provider = createChatProvider(chatEnv(), { fetchImpl: async () => streamResponse(source, { split: true }) });
  assert.equal(await collect(provider.stream(messages)), 'hello');
});

for (const [name, source, code] of [
  ['truncated response', delta('partial'), 'CHAT_INCOMPLETE'],
  ['unterminated done marker', delta('partial') + 'data: [DONE]', 'CHAT_INCOMPLETE'],
  ['empty reply', finished, 'CHAT_INCOMPLETE'],
  ['malformed JSON', 'data: invalid\n\n', 'CHAT_PROTOCOL'],
  ['upstream error envelope', 'data: {"error":{"message":"test-key-never-real"}}\n\n', 'CHAT_UPSTREAM'],
  ['bad response shape', 'data: {"unknown":true}\n\n', 'CHAT_PROTOCOL'],
  ['token limit finish', delta('partial') + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n', 'CHAT_INCOMPLETE'],
  ['filtered finish', 'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n', 'CHAT_INCOMPLETE'],
  ['overlong output', delta('x'.repeat(12001)) + finished, 'CHAT_TOO_LONG'],
  ['overlong event', 'data: ' + 'x'.repeat(200001), 'CHAT_PROTOCOL']
]) {
  test(`chat rejects ${name}`, async () => {
    const provider = createChatProvider(chatEnv(), { fetchImpl: async () => streamResponse(source) });
    await assert.rejects(collect(provider.stream(messages)), rejectsCode(code));
  });
}

test('chat rejects HTTP errors, wrong content type and redacts network error text', async () => {
  for (const [fetchImpl, code] of [
    [async () => new Response('test-key-never-real', { status: 401 }), 'CHAT_UPSTREAM'],
    [async () => Response.json({ content: 'not SSE' }), 'CHAT_PROTOCOL'],
    [async () => { throw new Error('test-key-never-real'); }, 'PROVIDER_UNAVAILABLE']
  ]) {
    await assert.rejects(collect(createChatProvider(chatEnv(), { fetchImpl }).stream(messages)), rejectsCode(code));
  }
});

test('chat validates secure endpoints, required configuration and message input before fetching', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return streamResponse(finished); };
  for (const config of [{ MODEL_BASE_URL: 'http://provider.invalid' }, { MODEL_BASE_URL: 'https://user:pass@provider.invalid' }, { MODEL_BASE_URL: 'https://provider.invalid?key=secret' }, { MODEL_API_KEY: '' }, { MODEL_NAME: '' }, { MODEL_TIMEOUT_MS: '-1' }, { MODEL_MAX_TOKENS: 'NaN' }]) {
    await assert.rejects(collect(createChatProvider(chatEnv(config), { fetchImpl }).stream(messages)), rejectsCode('PROVIDER_CONFIGURATION'));
  }
  await assert.rejects(collect(createChatProvider(chatEnv(), { fetchImpl }).stream([{ role: 'tool', content: 'invalid' }])), rejectsCode('CHAT_INPUT'));
  assert.equal(calls, 0);
});

test('chat cancels before fetching and while waiting for a body chunk', async () => {
  const before = new AbortController(); before.abort();
  let calls = 0;
  await assert.rejects(collect(createChatProvider(chatEnv(), { fetchImpl: () => { calls++; } }).stream(messages, { signal: before.signal })), rejectsCode('PROVIDER_CANCELLED'));
  assert.equal(calls, 0);
  const during = new AbortController();
  let cancelled = false;
  const provider = createChatProvider(chatEnv(), { fetchImpl: async () => {
    queueMicrotask(() => during.abort());
    return stalledResponse('text/event-stream', () => { cancelled = true; });
  } });
  await assert.rejects(collect(provider.stream(messages, { signal: during.signal })), rejectsCode('PROVIDER_CANCELLED'));
  assert.equal(cancelled, true);
});

test('chat deadlines cover stalled fetch and stalled body, and release the stream', async () => {
  await assert.rejects(collect(createChatProvider(chatEnv({ MODEL_TIMEOUT_MS: 10 }), { fetchImpl: () => new Promise(() => {}) }).stream(messages)), rejectsCode('PROVIDER_TIMEOUT'));
  let cancelled = false;
  const provider = createChatProvider(chatEnv({ MODEL_TIMEOUT_MS: 10 }), { fetchImpl: async () => stalledResponse('text/event-stream', () => { cancelled = true; }) });
  await assert.rejects(collect(provider.stream(messages)), rejectsCode('PROVIDER_TIMEOUT'));
  assert.equal(cancelled, true);
});

test('consumer return cancels the upstream chat body', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(delta('first'))); },
    cancel() { cancelled = true; }
  }), { headers: { 'content-type': 'text/event-stream' } });
  const iterator = createChatProvider(chatEnv(), { fetchImpl: async () => response }).stream(messages);
  assert.equal((await iterator.next()).value, 'first');
  await iterator.return();
  assert.equal(cancelled, true);
});

test('TTS stays disabled or fails closed for unknown providers and missing voice authorization', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; throw new Error('Unexpected fetch'); };
  for (const [env, code] of [[{}, 'TTS_DISABLED'], [ttsEnv({ TTS_PROVIDER: 'imaginary' }), 'PROVIDER_CONFIGURATION'], [ttsEnv({ TTS_VOICE_AUTHORIZED: undefined }), 'TTS_VOICE_UNAUTHORIZED'], [ttsEnv({ TTS_PROVIDER: 'fish-audio', TTS_VOICE_AUTHORIZED: 'false' }), 'TTS_VOICE_UNAUTHORIZED'], [ttsEnv({ TTS_VOICE: '' }), 'PROVIDER_CONFIGURATION']]) {
    await assert.rejects(createTtsProvider(env, { fetchImpl }).synthesize('Hello'), rejectsCode(code));
  }
  assert.equal(calls, 0);
});

test('TTS returns bounded binary data without storing or publishing media', async () => {
  // Synthetic header bytes only: no voice sample or playable recording.
  const bytes = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0);
  const provider = createTtsProvider(ttsEnv(), { fetchImpl: async (url, init) => {
    assert.equal(url, 'https://provider.invalid/v1/audio/speech');
    assert.equal(init.headers.authorization, 'Bearer test-key-never-real');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { model: 'test-tts', voice: 'authorized-test-voice', input: 'Hello', response_format: 'mp3' });
    return new Response(bytes, { headers: { 'content-type': 'audio/mpeg' } });
  } });
  assert.deepEqual(await provider.synthesize('Hello'), { kind: 'file', bytes, contentType: 'audio/mpeg' });
});

test('Fish Audio uses its REST endpoint, model header, and reference_id payload', async () => {
  const bytes = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0);
  const provider = createTtsProvider(ttsEnv({
    TTS_PROVIDER: 'fish-audio',
    TTS_BASE_URL: 'https://api.fish.audio/v1',
    TTS_MODEL: 's2.1-pro-free',
    TTS_VOICE: 'authorized-test-reference'
  }), { fetchImpl: async (url, init) => {
    assert.equal(url, 'https://api.fish.audio/v1/tts');
    assert.equal(init.headers.authorization, 'Bearer test-key-never-real');
    assert.equal(init.headers.model, 's2.1-pro-free');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { text: 'Hello', reference_id: 'authorized-test-reference', format: 'mp3' });
    return new Response(bytes, { headers: { 'content-type': 'audio/mpeg' } });
  } });
  assert.deepEqual(await provider.synthesize('Hello'), { kind: 'file', bytes, contentType: 'audio/mpeg' });
});

for (const [name, response, code] of [
  ['HTTP failure', () => new Response('test-key-never-real', { status: 500 }), 'TTS_UPSTREAM'],
  ['JSON response', () => Response.json({ success: true }), 'TTS_PROTOCOL'],
  ['empty audio', () => new Response(new Uint8Array(), { headers: { 'content-type': 'audio/mpeg' } }), 'TTS_INVALID_AUDIO'],
  ['HTML disguised as audio', () => new Response('<html>failure</html>', { headers: { 'content-type': 'audio/mpeg' } }), 'TTS_INVALID_AUDIO'],
  ['oversized header', () => new Response('x', { headers: { 'content-type': 'audio/mpeg', 'content-length': '10485761' } }), 'TTS_TOO_LARGE'],
  ['oversized body', () => new Response(new Uint8Array(10485761), { headers: { 'content-type': 'audio/mpeg' } }), 'TTS_TOO_LARGE']
]) {
  test(`TTS rejects ${name}`, async () => {
    await assert.rejects(createTtsProvider(ttsEnv(), { fetchImpl: async () => response() }).synthesize('Hello'), rejectsCode(code));
  });
}

test('TTS validates input, cancels before fetch, times out mid-body and redacts network errors', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; throw new Error('test-key-never-real'); };
  await assert.rejects(createTtsProvider(ttsEnv(), { fetchImpl }).synthesize(''), rejectsCode('TTS_INPUT'));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(createTtsProvider(ttsEnv(), { fetchImpl }).synthesize('Hello', { signal: controller.signal }), rejectsCode('PROVIDER_CANCELLED'));
  assert.equal(calls, 0);
  let cancelled = false;
  await assert.rejects(createTtsProvider(ttsEnv({ TTS_TIMEOUT_MS: 10 }), { fetchImpl: async () => stalledResponse('audio/mpeg', () => { cancelled = true; }) }).synthesize('Hello'), rejectsCode('PROVIDER_TIMEOUT'));
  assert.equal(cancelled, true);
  await assert.rejects(createTtsProvider(ttsEnv(), { fetchImpl }).synthesize('Hello'), rejectsCode('PROVIDER_UNAVAILABLE'));
});
