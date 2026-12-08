import { ProviderError, endpoint, required, integer, deadline, abortable, bodyChunks } from './common.js';

export function createTtsProvider(env, { fetchImpl = globalThis.fetch } = {}) {
  return {
    async synthesize(text, { signal } = {}) {
      const provider = env.TTS_PROVIDER || 'disabled';
      if (provider === 'disabled') throw new ProviderError('TTS_DISABLED', 'Speech provider is not configured.', 503);
      if (!['openai-compatible', 'fish-audio'].includes(provider)) throw new ProviderError('PROVIDER_CONFIGURATION', 'Unsupported speech provider.', 503);
      const url = endpoint(required(env.TTS_BASE_URL), provider === 'fish-audio' ? 'tts' : 'audio/speech');
      const key = required(env.TTS_API_KEY), model = required(env.TTS_MODEL), voice = required(env.TTS_VOICE);
      if (env.TTS_VOICE_AUTHORIZED !== 'true') throw new ProviderError('TTS_VOICE_UNAUTHORIZED', 'Speech voice authorization is not configured.', 503);
      if (typeof text !== 'string' || !text.trim() || text.length > 12000) throw new ProviderError('TTS_INPUT', 'Speech input is invalid.', 400);
      const operation = deadline(signal, integer(env.TTS_TIMEOUT_MS, 60000, 300000));
      let response;
      try {
        operation.signal.throwIfAborted();
        const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'audio/mpeg' };
        const body = provider === 'fish-audio'
          ? { text, reference_id: voice, format: 'mp3' }
          : { model, voice, input: text, response_format: 'mp3' };
        if (provider === 'fish-audio') headers.model = model;
        response = await abortable(fetchImpl(url, {
          method: 'POST', redirect: 'error', signal: operation.signal,
          headers,
          body: JSON.stringify(body)
        }), operation.signal);
        if (!response.ok) throw new ProviderError('TTS_UPSTREAM', 'Speech provider rejected the request.');
        const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (!response.body || !['audio/mpeg', 'audio/mp3', 'application/octet-stream'].includes(type)) throw new ProviderError('TTS_PROTOCOL', 'Speech provider did not return MP3 audio.');
        const declared = Number(response.headers.get('content-length') || 0);
        if (declared > 10 * 1024 * 1024) throw new ProviderError('TTS_TOO_LARGE', 'Speech audio is too large.');
        const chunks = [];
        let size = 0;
        for await (const chunk of bodyChunks(response, operation.signal)) {
          size += chunk.byteLength;
          if (size > 10 * 1024 * 1024) throw new ProviderError('TTS_TOO_LARGE', 'Speech audio is too large.');
          chunks.push(chunk);
        }
        operation.signal.throwIfAborted();
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        const id3 = size >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
        const frame = size >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
        if (!id3 && !frame) throw new ProviderError('TTS_INVALID_AUDIO', 'Speech provider returned invalid audio.');
        return { kind: 'file', bytes, contentType: 'audio/mpeg' };
      } catch (error) { throw operation.error(error); }
      finally {
        if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
        operation.close();
      }
    }
  };
}
