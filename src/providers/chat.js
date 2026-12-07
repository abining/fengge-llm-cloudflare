import { ProviderError, endpoint, required, integer, deadline, abortable, bodyChunks } from './common.js';

// SSE framing survives UTF-8 and CRLF boundaries split across network chunks.
async function* events(response, signal) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '', data = [], size = 0;
  function* consume(eof = false) {
    let end;
    while ((end = pending.search(/[\r\n]/)) >= 0) {
      if (!eof && pending[end] === '\r' && end === pending.length - 1) break;
      const line = pending.slice(0, end);
      pending = pending.slice(end + (pending[end] === '\r' && pending[end + 1] === '\n' ? 2 : 1));
      if (!line) {
        if (data.length) yield data.join('\n');
        data = []; size = 0;
      } else {
        size += line.length;
        if (size > 200000) throw new ProviderError('CHAT_PROTOCOL', 'Chat stream event is too large.');
        if (line === 'data') data.push('');
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (pending.length + size > 200000) throw new ProviderError('CHAT_PROTOCOL', 'Chat stream event is too large.');
  }
  for await (const bytes of bodyChunks(response, signal)) {
    pending += decoder.decode(bytes, { stream: true });
    yield* consume();
  }
  pending += decoder.decode();
  yield* consume(true);
  // An unterminated SSE event is deliberately not accepted as a completed reply.
}

export function createChatProvider(env, { fetchImpl = globalThis.fetch } = {}) {
  return {
    async *stream(messages, { signal } = {}) {
      const provider = env.CHAT_PROVIDER || 'disabled';
      if (provider === 'disabled') throw new ProviderError('CHAT_DISABLED', 'Chat provider is not configured.', 503);
      if (provider !== 'openai-compatible') throw new ProviderError('PROVIDER_CONFIGURATION', 'Unsupported chat provider.', 503);
      const url = endpoint(required(env.MODEL_BASE_URL), 'chat/completions');
      const key = required(env.MODEL_API_KEY), model = required(env.MODEL_NAME);
      const timeout = integer(env.MODEL_TIMEOUT_MS, 60000, 300000);
      const maxTokens = integer(env.MODEL_MAX_TOKENS, 2048, 32000);
      if (!Array.isArray(messages) || !messages.length || messages.length > 100 || messages.some(message => !['system', 'user', 'assistant'].includes(message?.role) || typeof message.content !== 'string' || message.content.length > 12000)) throw new ProviderError('CHAT_INPUT', 'Chat messages are invalid.', 400);
      const operation = deadline(signal, timeout);
      let response;
      try {
        operation.signal.throwIfAborted();
        response = await abortable(fetchImpl(url, {
          method: 'POST', redirect: 'error', signal: operation.signal,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({ model, stream: true, max_tokens: maxTokens, messages: messages.map(({ role, content }) => ({ role, content })) })
        }), operation.signal);
        if (!response.ok) throw new ProviderError('CHAT_UPSTREAM', 'Chat provider rejected the request.');
        if (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') throw new ProviderError('CHAT_PROTOCOL', 'Chat provider did not return an event stream.');
        let complete = false, content = '', terminal = false;
        for await (const event of events(response, operation.signal)) {
          if (event.trim() === '[DONE]') { complete = true; break; }
          let parsed;
          try { parsed = JSON.parse(event); } catch { throw new ProviderError('CHAT_PROTOCOL', 'Chat stream contains invalid JSON.'); }
          if (!parsed || parsed.error) throw new ProviderError('CHAT_UPSTREAM', 'Chat provider reported a failure.');
          if (!Array.isArray(parsed.choices)) throw new ProviderError('CHAT_PROTOCOL', 'Chat stream has an invalid response shape.');
          if (!parsed.choices.length) continue;
          const choice = parsed.choices.find(item => item.index === 0) || (parsed.choices.length === 1 && parsed.choices[0].index === undefined ? parsed.choices[0] : null);
          if (!choice) continue;
          if (choice.finish_reason && choice.finish_reason !== 'stop') throw new ProviderError('CHAT_INCOMPLETE', 'Chat reply did not finish normally.');
          const text = choice.delta?.content;
          if (text !== undefined && text !== null && typeof text !== 'string') throw new ProviderError('CHAT_PROTOCOL', 'Chat stream contains invalid text.');
          if (text) {
            if (terminal) throw new ProviderError('CHAT_PROTOCOL', 'Chat stream continued after completion.');
            content += text;
            if (content.length > 12000) throw new ProviderError('CHAT_TOO_LONG', 'Chat reply is too long.');
            yield text;
          }
          if (choice.finish_reason === 'stop') terminal = true;
        }
        operation.signal.throwIfAborted();
        if (!complete || !content.trim()) throw new ProviderError('CHAT_INCOMPLETE', 'Chat stream ended without a complete reply.');
      } catch (error) { throw operation.error(error); }
      finally {
        if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
        operation.close();
      }
    }
  };
}
