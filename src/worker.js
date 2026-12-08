import { claimAiRequest, claimOtpSend, consumeChallenge, createChallenge, creditAccount, completeAiDebit, getAccount, getAiDebitRequest, getLedger, getSession, reconcileStaleAiDebits, refundAccount, reserveAiDebit, revokeSession } from "./data/index.js";
import { sendOtpEmail } from "./auth/email.js";
import { clearSessionCookie, createOtp, newSessionToken, otpDigest, readCookie, sessionCookie, sessionTokenHash } from "./auth/session.js";
import { createChatProvider, createTtsProvider } from "./providers/index.js";
import { deleteMedia, getMedia, purgeExpiredMedia, storeMedia } from "./media/index.js";

function json(body, status = 200, headers = {}) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin", ...headers }
  });
}

function sameOrigin(request) {
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}

async function readJson(request) {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return null;
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > 8192) return null;
  try {
    const value = JSON.parse(body);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function authenticatedUser(request, env) {
  const token = readCookie(request, "__Host-fengge_session");
  const tokenHash = await sessionTokenHash(token);
  if (!tokenHash) return null;
  return getSession(env.DB, tokenHash);
}

async function authRoute(request, env, pathname) {
  if (pathname === "/api/auth/challenges") {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
    const input = await readJson(request);
    if (!input || typeof input.email !== "string" || !["register", "login"].includes(input.purpose)) return json({ error: "invalid_request" }, 400);
    const now = Date.now();
    const requestId = crypto.randomUUID();
    try {
      const allowed = await claimOtpSend(env.DB, { email: input.email, requestId, now });
      if (!allowed) return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
      const code = createOtp();
      const codeDigest = await otpDigest(code, env.OTP_SECRET);
      const challenge = await createChallenge(env.DB, { email: input.email, purpose: input.purpose, codeDigest, expiresAt: now + 10 * 60 * 1000, now });
      try {
        await sendOtpEmail(env, challenge.email, code);
      } catch {
        await env.DB.prepare("UPDATE auth_challenges SET invalidated_at = ? WHERE id = ? AND consumed_at IS NULL").bind(Date.now(), challenge.id).run();
        return json({ error: "email_service_unavailable" }, 503);
      }
      return json({ status: "accepted", challengeId: challenge.id }, 202);
    } catch (error) {
      if (error?.code === "invalid_input") return json({ error: "invalid_request" }, 400);
      return json({ error: "auth_service_unavailable" }, 503);
    }
  }

  if (pathname === "/api/auth/session") {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
    const input = await readJson(request);
    if (!input || typeof input.challengeId !== "string" || typeof input.code !== "string") return json({ error: "invalid_request" }, 400);
    try {
      const codeDigest = await otpDigest(input.code, env.OTP_SECRET);
      const tenths = env.WELCOME_CREDIT_TENTHS === undefined || env.WELCOME_CREDIT_TENTHS === "" ? 0 : Number(env.WELCOME_CREDIT_TENTHS);
      if (!Number.isSafeInteger(tenths) || tenths < 0 || tenths > 1_000_000_000_000 || tenths % 10 !== 0) return json({ error: "auth_service_unavailable" }, 503);
      const { token, tokenHash } = await newSessionToken();
      const now = Date.now();
      const auth = await consumeChallenge(env.DB, { challengeId: input.challengeId, codeDigest, sessionTokenHash: tokenHash, sessionExpiresAt: now + 30 * 24 * 60 * 60 * 1000, welcomeCredits: tenths / 10, now });
      if (!auth) return json({ error: "invalid_or_expired_code" }, 401);
      return json({ user: auth.user }, 201, { "set-cookie": sessionCookie(token) });
    } catch (error) {
      if (error?.code === "invalid_input") return json({ error: "invalid_request" }, 400);
      return json({ error: "auth_service_unavailable" }, 503);
    }
  }

  if (pathname === "/api/auth/me") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    try {
      const auth = await authenticatedUser(request, env);
      return auth ? json({ user: auth.user }) : json({ error: "unauthorized" }, 401);
    } catch {
      return json({ error: "auth_service_unavailable" }, 503);
    }
  }

  if (pathname === "/api/auth/logout") {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
    try {
      const tokenHash = await sessionTokenHash(readCookie(request, "__Host-fengge_session"));
      if (tokenHash) await revokeSession(env.DB, tokenHash);
      return json({ status: "ok" }, 200, { "set-cookie": clearSessionCookie() });
    } catch {
      return json({ error: "auth_service_unavailable" }, 503);
    }
  }
  return null;
}

function isAdministrator(user, env) {
  if (user.role === "admin") return true;
  const allowlist = String(env.ADMIN_EMAILS || "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean);
  return allowlist.includes(user.email);
}

async function accountRoute(request, env, pathname) {
  const auth = await authenticatedUser(request, env);
  if (!auth) return json({ error: "unauthorized" }, 401);
  if (pathname === "/api/account") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    const [account, ledger] = await Promise.all([getAccount(env.DB, auth.user.id), getLedger(env.DB, auth.user.id, { limit: 20 })]);
    return json({ account, ledger });
  }
  if (pathname === "/api/admin/credits") {
    if (!isAdministrator(auth.user, env)) return json({ error: "forbidden" }, 403);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
    const input = await readJson(request);
    if (!input || typeof input.userId !== "string" || typeof input.idempotencyKey !== "string" || typeof input.reason !== "string" || !["credit", "debit"].includes(input.operation)) {
      return json({ error: "invalid_request" }, 400);
    }
    try {
      const operation = input.operation === "credit" ? creditAccount : debitAccount;
      const entry = await operation(env.DB, {
        userId: input.userId,
        actorUserId: auth.user.id,
        amount: input.amount,
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
        now: Date.now()
      });
      return json({ entry });
    } catch (error) {
      const status = error?.code === "invalid_input" ? 400 : error?.code === "account_not_found" ? 404 : 409;
      return json({ error: error?.code || "billing_unavailable" }, status);
    }
  }
  const adminLedger = pathname.match(/^\/api\/admin\/users\/([0-9a-f-]{36})\/ledger$/i);
  if (adminLedger) {
    if (!isAdministrator(auth.user, env)) return json({ error: "forbidden" }, 403);
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    const account = await getAccount(env.DB, adminLedger[1]);
    if (!account) return json({ error: "account_not_found" }, 404);
    return json({ account, ledger: await getLedger(env.DB, adminLedger[1], { limit: 100 }) });
  }
  return json({ error: "not_found" }, 404);
}

function chatConfiguration(env) {
  return env.CHAT_PROVIDER === "openai-compatible" &&
    typeof env.MODEL_BASE_URL === "string" && env.MODEL_BASE_URL.trim() &&
    typeof env.MODEL_API_KEY === "string" && env.MODEL_API_KEY.trim() &&
    typeof env.MODEL_NAME === "string" && env.MODEL_NAME.trim();
}

async function chatRoute(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
  const auth = await authenticatedUser(request, env);
  if (!auth) return json({ error: "unauthorized" }, 401);
  if (!chatConfiguration(env)) return json({ error: "chat_not_configured" }, 503);

  const input = await readJson(request);
  if (!input || !Array.isArray(input.messages) || !input.messages.length || input.messages.length > 100 || input.messages.some((message) => !message || !["system", "user", "assistant"].includes(message.role) || typeof message.content !== "string" || message.content.length > 12000)) {
    return json({ error: "invalid_request" }, 400);
  }
  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length < 8 || input.idempotencyKey.length > 123) return json({ error: "invalid_request" }, 400);
  const amount = env.CHAT_CREDIT_COST === undefined || env.CHAT_CREDIT_COST === "" ? 1 : Number(env.CHAT_CREDIT_COST);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) return json({ error: "chat_billing_not_configured" }, 503);

  const requestId = crypto.randomUUID();
  if (!(await claimAiRequest(env.DB, { userId: auth.user.id, requestId, now: Date.now() }))) return json({ error: "ai_rate_limited" }, 429, { "retry-after": "3600" });

  let reservation;
  try {
    reservation = await reserveAiDebit(env.DB, {
      userId: auth.user.id,
      amount,
      idempotencyKey: `chat:${input.idempotencyKey}`,
      reason: "chat completion",
      requestType: "chat",
      now: Date.now()
    });
  } catch (error) {
    const status = error?.code === "insufficient_credits" ? 402 : error?.code === "account_not_found" ? 404 : error?.code === "invalid_input" ? 400 : 503;
    return json({ error: error?.code || "chat_billing_unavailable" }, status);
  }
  if (reservation.replayed) return json({ error: reservation.request?.status === "pending" ? "chat_request_pending" : "chat_request_replayed" }, 409);

  const cancellation = new AbortController();
  const abortForRequest = () => cancellation.abort(request.signal.reason);
  if (request.signal.aborted) abortForRequest();
  else request.signal.addEventListener("abort", abortForRequest, { once: true });
  const provider = createChatProvider(env);
  const iterator = provider.stream(input.messages, { signal: cancellation.signal })[Symbol.asyncIterator]();
  let firstChunk;
  try {
    firstChunk = await iterator.next();
  } catch (error) {
    request.signal.removeEventListener("abort", abortForRequest);
    try {
      await refundAccount(env.DB, {
        userId: auth.user.id,
        debitId: reservation.id,
        idempotencyKey: `chat-refund:${reservation.id}`,
        reason: "chat provider failure",
        now: Date.now()
      });
    } catch {
      return json({ error: "chat_refund_unavailable" }, 503);
    }
    const code = error?.code || "CHAT_UNAVAILABLE";
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
    return json({ error: code.toLowerCase() }, status);
  }

  const encoder = new TextEncoder();
  const operationKey = `chat:${input.idempotencyKey}`;
  let settled = false;
  let refunded = false;
  const refund = async () => {
    if (settled || refunded) return;
    await refundAccount(env.DB, {
      userId: auth.user.id,
      debitId: reservation.id,
      idempotencyKey: `chat-refund:${reservation.id}`,
      reason: "chat provider failure",
      now: Date.now()
    });
    refunded = true;
  };
  const cleanup = () => request.signal.removeEventListener("abort", abortForRequest);
  const body = new ReadableStream({
    async start(controller) {
      if (firstChunk.done) {
        try {
          const completion = await completeAiDebit(env.DB, { userId: auth.user.id, idempotencyKey: operationKey, now: Date.now() });
          if (completion.status !== "completed") throw Object.assign(new Error("request_expired"), { code: "AI_REQUEST_EXPIRED" });
          settled = true;
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
          cleanup();
        } catch (error) {
          await refund().catch(() => {});
          controller.error(error);
          cleanup();
        }
      } else {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: firstChunk.value })}\n\n`));
      }
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          const completion = await completeAiDebit(env.DB, { userId: auth.user.id, idempotencyKey: operationKey, now: Date.now() });
          if (completion.status !== "completed") throw Object.assign(new Error("request_expired"), { code: "AI_REQUEST_EXPIRED" });
          settled = true;
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
          cleanup();
          return;
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: next.value })}\n\n`));
      } catch (error) {
        try {
          await refund();
          const code = error?.code || "CHAT_UNAVAILABLE";
          controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ error: code.toLowerCase() })}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch {
          controller.error(new Error("chat_stream_failed"));
        }
        cleanup();
      }
    },
    async cancel(reason) {
      cancellation.abort(reason);
      await iterator.return?.();
      await refund();
      cleanup();
    }
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-credit-cost": String(reservation.delta * -1) }
  });
}

function ttsConfiguration(env) {
  return ["openai-compatible", "fish-audio"].includes(env.TTS_PROVIDER) &&
    typeof env.TTS_BASE_URL === "string" && env.TTS_BASE_URL.trim() &&
    typeof env.TTS_API_KEY === "string" && env.TTS_API_KEY.trim() &&
    typeof env.TTS_MODEL === "string" && env.TTS_MODEL.trim() &&
    typeof env.TTS_VOICE === "string" && env.TTS_VOICE.trim() &&
    env.TTS_VOICE_AUTHORIZED === "true";
}

async function ttsRoute(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  if (!sameOrigin(request)) return json({ error: "forbidden" }, 403);
  const auth = await authenticatedUser(request, env);
  if (!auth) return json({ error: "unauthorized" }, 401);
  const input = await readJson(request);
  if (!input || typeof input.text !== "string" || !input.text.trim() || input.text.length > 12000 || typeof input.idempotencyKey !== "string" || input.idempotencyKey.length < 8 || input.idempotencyKey.length > 124) return json({ error: "invalid_request" }, 400);
  const operationKey = `tts:${input.idempotencyKey}`;
  let existingRequest;
  try {
    existingRequest = await getAiDebitRequest(env.DB, { userId: auth.user.id, idempotencyKey: operationKey });
  } catch {
    return json({ error: "tts_billing_unavailable" }, 503);
  }
  if (existingRequest) {
    if (existingRequest.request.type !== "tts") return json({ error: "idempotency_conflict" }, 409);
    if (existingRequest.request.status === "completed" && existingRequest.request.resultMediaId) {
      if (!env.MEDIA || typeof env.MEDIA.get !== "function") return json({ error: "media_unavailable" }, 503);
      try {
        const existing = await getMedia(env.DB, env.MEDIA, { id: existingRequest.request.resultMediaId, userId: auth.user.id, now: Date.now() });
        if (existing) return json({ media: existing.media, charge: { amount: existingRequest.amount, currency: "credits", status: "settled" } }, 201);
        return json({ error: "tts_result_expired" }, 410);
      } catch {
        return json({ error: "media_service_unavailable" }, 503);
      }
    }
    return json({ error: existingRequest.request.status === "pending" ? "tts_request_pending" : "tts_request_replayed" }, 409);
  }
  if (!ttsConfiguration(env)) return json({ error: "tts_not_configured" }, 503);
  if (!env.MEDIA || typeof env.MEDIA.put !== "function" || typeof env.MEDIA.get !== "function" || typeof env.MEDIA.delete !== "function") return json({ error: "media_unavailable" }, 503);
  const amount = env.TTS_CREDIT_COST === undefined || env.TTS_CREDIT_COST === "" ? 1 : Number(env.TTS_CREDIT_COST);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) return json({ error: "tts_billing_not_configured" }, 503);

  const requestId = crypto.randomUUID();
  if (!(await claimAiRequest(env.DB, { userId: auth.user.id, requestId, now: Date.now() }))) return json({ error: "ai_rate_limited" }, 429, { "retry-after": "3600" });

  let reservation;
  try {
    reservation = await reserveAiDebit(env.DB, {
      userId: auth.user.id,
      amount,
      idempotencyKey: operationKey,
      reason: "speech synthesis",
      requestType: "tts",
      now: Date.now()
    });
  } catch (error) {
    const status = error?.code === "insufficient_credits" ? 402 : error?.code === "account_not_found" ? 404 : error?.code === "invalid_input" ? 400 : 503;
    return json({ error: error?.code || "tts_billing_unavailable" }, status);
  }
  if (reservation.replayed) return json({ error: reservation.request?.status === "pending" ? "tts_request_pending" : "tts_request_replayed" }, 409);

  let storedMedia;
  const cancellation = new AbortController();
  const abortForRequest = () => cancellation.abort(request.signal.reason);
  if (request.signal.aborted) abortForRequest();
  else request.signal.addEventListener("abort", abortForRequest, { once: true });
  try {
    const audio = await createTtsProvider(env).synthesize(input.text, { signal: cancellation.signal });
    cancellation.signal.throwIfAborted();
    const now = Date.now();
    const ttl = env.MEDIA_TTL_MS === undefined || env.MEDIA_TTL_MS === "" ? 7 * 24 * 60 * 60 * 1000 : Number(env.MEDIA_TTL_MS);
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 30 * 24 * 60 * 60 * 1000) throw Object.assign(new Error("configuration"), { code: "MEDIA_CONFIGURATION", status: 503 });
    storedMedia = await storeMedia(env.DB, env.MEDIA, {
      userId: auth.user.id,
      body: audio.bytes,
      contentType: audio.contentType,
      expiresAt: now + ttl,
      now
    });
    cancellation.signal.throwIfAborted();
    const completion = await completeAiDebit(env.DB, { userId: auth.user.id, idempotencyKey: `tts:${input.idempotencyKey}`, resultMediaId: storedMedia.id, now: Date.now() });
    if (completion.status !== "completed") throw Object.assign(new Error("request_expired"), { code: "AI_REQUEST_EXPIRED", status: 409 });
    return json({ media: storedMedia, charge: { amount, currency: "credits", status: "settled" } }, 201);
  } catch (error) {
    request.signal.removeEventListener("abort", abortForRequest);
    cancellation.abort(error);
    if (storedMedia?.id) await deleteMedia(env.DB, env.MEDIA, { id: storedMedia.id, userId: auth.user.id, now: Date.now() }).catch(() => {});
    try {
      await refundAccount(env.DB, {
        userId: auth.user.id,
        debitId: reservation.id,
        idempotencyKey: `tts-refund:${reservation.id}`,
        reason: "speech synthesis failure",
        now: Date.now()
      });
    } catch (refundError) {
      if (refundError?.code === "already_refunded") return json({ error: "ai_request_expired" }, 409);
      return json({ error: "tts_refund_unavailable" }, 503);
    }
    const code = error?.code || "TTS_UNAVAILABLE";
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
    return json({ error: code.toLowerCase() }, status);
  }
  finally {
    request.signal.removeEventListener("abort", abortForRequest);
  }
}

async function mediaRoute(request, env, pathname) {
  const match = pathname.match(/^\/api\/media\/([^/]+)$/);
  if (!match) return json({ error: "not_found" }, 404);
  if (!env.DB || typeof env.DB.prepare !== "function" || !env.MEDIA || typeof env.MEDIA.get !== "function" || typeof env.MEDIA.delete !== "function") return json({ error: "media_unavailable" }, 503);
  if (request.method !== "GET" && request.method !== "DELETE") return json({ error: "method_not_allowed" }, 405, { allow: "GET, DELETE" });
  if (request.method === "DELETE" && !sameOrigin(request)) return json({ error: "forbidden" }, 403);
  const auth = await authenticatedUser(request, env);
  if (!auth) return json({ error: "unauthorized" }, 401);
  const id = match[1];
  if (request.method === "DELETE") {
    const deleted = await deleteMedia(env.DB, env.MEDIA, { id, userId: auth.user.id, now: Date.now() });
    return deleted ? json({ status: "deleted" }) : json({ error: "media_not_found" }, 404);
  }
  const result = await getMedia(env.DB, env.MEDIA, { id, userId: auth.user.id, now: Date.now() });
  if (!result) return json({ error: "media_not_found" }, 404);
  return new Response(result.object.body, {
    status: 200,
    headers: {
      "content-type": result.media.contentType,
      "content-length": String(result.media.byteSize),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin"
    }
  });
}

export default {
  async scheduled(_event, env, ctx) {
    if (!env.DB || typeof env.DB.prepare !== "function") return;
    const now = Date.now();
    const tasks = [reconcileStaleAiDebits(env.DB, { now, limit: 100 }).catch(() => {})];
    if (env.MEDIA && typeof env.MEDIA.delete === "function") tasks.push(purgeExpiredMedia(env.DB, env.MEDIA, { now, limit: 100 }).catch(() => {}));
    ctx.waitUntil(Promise.all(tasks));
  },
  async fetch(request, env) {
  const { pathname } = new URL(request.url);

    if (pathname === "/api/health") {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      }

      const bindings = {
        database: typeof env.DB?.prepare === "function",
        media: typeof env.MEDIA?.get === "function",
        assets: typeof env.ASSETS?.fetch === "function"
      };
      const bound = Object.values(bindings).every(Boolean);
      return json({
        status: bound ? "ok" : "configuration_incomplete",
        service: "fengge-llm-cloudflare",
        stage: "scaffold",
        bindings,
        storageConnectivity: "not_checked",
        businessFeaturesReady: false
      }, bound ? 200 : 503);
    }

    if (pathname === "/api/chat") {
      if (!env.DB || typeof env.DB.prepare !== "function") return json({ error: "database_unavailable" }, 503);
      try { return await chatRoute(request, env); }
      catch { return json({ error: "chat_service_unavailable" }, 503); }
    }

    if (pathname === "/api/tts") {
      if (!env.DB || typeof env.DB.prepare !== "function") return json({ error: "database_unavailable" }, 503);
      try { return await ttsRoute(request, env); }
      catch { return json({ error: "tts_service_unavailable" }, 503); }
    }

    if (pathname === "/api/media" || pathname.startsWith("/api/media/")) {
      try { return await mediaRoute(request, env, pathname); }
      catch { return json({ error: "media_service_unavailable" }, 503); }
    }

    if (pathname.startsWith("/api/auth/")) {
      if (!env.DB || typeof env.DB.prepare !== "function") return json({ error: "database_unavailable" }, 503);
      return await authRoute(request, env, pathname) || json({ error: "not_found" }, 404);
    }

    if (pathname === "/api/account" || pathname.startsWith("/api/admin/")) {
      if (!env.DB || typeof env.DB.prepare !== "function") return json({ error: "database_unavailable" }, 503);
      try { return await accountRoute(request, env, pathname); }
      catch (error) {
        if (error?.code === "invalid_input") return json({ error: "invalid_request" }, 400);
        return json({ error: "account_service_unavailable" }, 503);
      }
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return json({ error: "not_found" }, 404);
    }

    if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
      return json({ error: "assets_unavailable" }, 503);
    }

    return env.ASSETS.fetch(request);
  }
};
