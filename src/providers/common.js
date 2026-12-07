export class ProviderError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

export function endpoint(base, suffix) {
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${suffix}`;
    return url.href;
  } catch {
    throw new ProviderError('PROVIDER_CONFIGURATION', 'Provider requires a valid HTTPS base URL.', 503);
  }
}

export function required(value) {
  if (typeof value !== 'string' || !value.trim()) throw new ProviderError('PROVIDER_CONFIGURATION', 'Provider configuration is incomplete.', 503);
  return value.trim();
}

export function integer(value, fallback, max) {
  const number = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new ProviderError('PROVIDER_CONFIGURATION', 'Provider numeric configuration is invalid.', 503);
  return number;
}

export function deadline(parent, milliseconds) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, milliseconds);
  return {
    signal: controller.signal,
    error(error) {
      if (controller.signal.aborted) return new ProviderError(timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_CANCELLED', timedOut ? 'Provider request timed out.' : 'Provider request was cancelled.', timedOut ? 504 : 499);
      return error instanceof ProviderError ? error : new ProviderError('PROVIDER_UNAVAILABLE', 'Provider request failed.');
    },
    close() { clearTimeout(timer); parent?.removeEventListener('abort', abort); }
  };
}

export async function abortable(promise, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        abort = () => reject(new Error('Aborted'));
        signal.addEventListener('abort', abort, { once: true });
      })
    ]);
  } finally { signal.removeEventListener('abort', abort); }
}

export async function* bodyChunks(response, signal) {
  const reader = response.body.getReader();
  try {
    while (true) {
      const result = await abortable(reader.read(), signal);
      if (result.done) return;
      yield result.value;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
