import { claimOtpSend, consumeChallenge, createChallenge, creditAccount, debitAccount, getAccount, getLedger, getSession, revokeSession } from "./data/index.js";
import { sendOtpEmail } from "./auth/email.js";
import { clearSessionCookie, createOtp, newSessionToken, otpDigest, readCookie, sessionCookie, sessionTokenHash } from "./auth/session.js";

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
      const { token, tokenHash } = await newSessionToken();
      const now = Date.now();
      const auth = await consumeChallenge(env.DB, { challengeId: input.challengeId, codeDigest, sessionTokenHash: tokenHash, sessionExpiresAt: now + 30 * 24 * 60 * 60 * 1000, now });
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

export default {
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
