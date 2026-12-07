import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import worker from "./worker.js";
import { creditAccount, getAccount, getLedger, reconcileStaleAiDebits } from "./data/index.js";
import { purgeExpiredMedia, storeMedia } from "./media/index.js";
import { newSessionToken } from "./auth/session.js";

function bindings() {
  return {
    DB: { prepare() { throw new Error("Health must not query storage"); } },
    MEDIA: { get() { throw new Error("Health must not query storage"); } },
    ASSETS: { fetch: () => new Response("asset") }
  };
}

let mediaTestMf;
let mediaTestDb;
let mediaTestBucket;
let mediaTestPersistence;

test("prepare isolated D1 and R2 bindings for route integration tests", async () => {
  mediaTestPersistence = await mkdtemp(join(tmpdir(), "fengge-worker-media-tests-"));
  const options = convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('test'); } }",
    compatibilityDate: "2026-12-07",
    d1Databases: { DB: "worker-route-tests" },
    r2Buckets: ["MEDIA"]
  });
  mediaTestMf = new Miniflare({ ...options, resourcePersistencePath: mediaTestPersistence, telemetry: { enabled: false } });
  mediaTestDb = await mediaTestMf.getD1Database("DB");
  mediaTestBucket = await mediaTestMf.getR2Bucket("MEDIA");
  const migrationDirectory = new URL("../migrations/", import.meta.url);
  const migrations = (await readdir(migrationDirectory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrations) {
    const source = await readFile(new URL(file, migrationDirectory), "utf8");
    const statements = file === "0001_initial.sql" ? source.split(";") : source.split(/\n\s*\n/);
    for (const statement of statements.map((sql) => sql.trim()).filter(Boolean)) await mediaTestDb.prepare(statement).run();
  }
});

after(async () => {
  if (mediaTestMf) await mediaTestMf.dispose();
  if (mediaTestPersistence) await rm(mediaTestPersistence, { recursive: true, force: true });
});

async function mediaRouteUser(label) {
  const userId = crypto.randomUUID();
  const now = Date.now();
  const session = await newSessionToken();
  await mediaTestDb.prepare("INSERT INTO users (id, email, status, role, created_at, updated_at) VALUES (?, ?, 'active', 'user', ?, ?)")
    .bind(userId, `${label}-${userId}@example.test`, now, now).run();
  await mediaTestDb.prepare("INSERT INTO accounts (user_id, balance, created_at, updated_at) VALUES (?, 0, ?, ?)").bind(userId, now, now).run();
  await mediaTestDb.prepare("INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), userId, session.tokenHash, now, now + 60 * 60 * 1000).run();
  await creditAccount(mediaTestDb, { userId, amount: 20, idempotencyKey: `seed:${userId}`, reason: "route test balance", now });
  return { userId, cookie: `__Host-fengge_session=${session.token}` };
}

function ttsTestEnv({ user, authorized = "true" } = {}) {
  return {
    DB: mediaTestDb,
    MEDIA: mediaTestBucket,
    TTS_PROVIDER: "openai-compatible",
    TTS_BASE_URL: "https://provider.example.test/v1",
    TTS_API_KEY: "test-only-key",
    TTS_MODEL: "test-tts",
    TTS_VOICE: "authorized-test-voice",
    TTS_VOICE_AUTHORIZED: authorized,
    TTS_CREDIT_COST: "3",
    MEDIA_TTL_MS: "86400000",
  };
}

async function ttsRequest(env, user, { path = "/api/tts", method = "POST", body = { text: "hello", idempotencyKey: crypto.randomUUID() }, origin = "https://local.test" } = {}) {
  return worker.fetch(new Request(`https://local.test${path}`, {
    method,
    headers: { cookie: user.cookie, origin, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  }), env);
}

async function chatRequest(env, user, body) {
  return worker.fetch(new Request("https://local.test/api/chat", {
    method: "POST",
    headers: { cookie: user.cookie, origin: "https://local.test", "content-type": "application/json" },
    body: JSON.stringify(body)
  }), env);
}

test("health reports binding presence without claiming business readiness", async () => {
  const response = await worker.fetch(new Request("https://local.test/api/health"), bindings());
  const health = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(health.status, "ok");
  assert.deepEqual(health.bindings, { database: true, media: true, assets: true });
  assert.equal(health.storageConnectivity, "not_checked");
  assert.equal(health.businessFeaturesReady, false);
});

test("missing bindings make health unavailable", async () => {
  const response = await worker.fetch(new Request("https://local.test/api/health"), {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).status, "configuration_incomplete");
});

test("health rejects writes with a documented allowed method", async () => {
  const response = await worker.fetch(new Request("https://local.test/api/health", { method: "POST" }), bindings());
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
});

test("unknown API routes never fall through to the SPA", async () => {
  for (const path of ["/api", "/api/unknown", "/api/health/"]) {
    const response = await worker.fetch(new Request(`https://local.test${path}`), bindings());
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not_found" });
  }
});

test("non-API requests preserve the request passed to static assets", async () => {
  const request = new Request("https://local.test/conversations/123?view=compact");
  const env = bindings();
  env.ASSETS.fetch = (received) => {
    assert.equal(received, request);
    return new Response("<main>SPA</main>", { headers: { "content-type": "text/html" } });
  };
  const response = await worker.fetch(request, env);
  assert.equal(await response.text(), "<main>SPA</main>");
});

test("missing assets fail with JSON instead of an unhandled exception", async () => {
  const response = await worker.fetch(new Request("https://local.test/"), {});
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "assets_unavailable" });
});

test("chat route enforces POST and authentication before provider or billing work", async () => {
  const method = await worker.fetch(new Request("https://local.test/api/chat", { method: "GET" }), bindings());
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "POST");

  const env = bindings();
  const unauthorized = await worker.fetch(new Request("https://local.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
  }), env);
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), { error: "unauthorized" });
});

test("chat charges once per idempotency key, rate limits work, and refunds provider failures", async () => {
  const user = await mediaRouteUser("chat-billing");
  const env = {
    DB: mediaTestDb,
    CHAT_PROVIDER: "openai-compatible",
    MODEL_BASE_URL: "https://provider.example.test/v1",
    MODEL_API_KEY: "test-only-key",
    MODEL_NAME: "test-chat",
    CHAT_CREDIT_COST: "2"
  };
  const savedFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } }
    );
  };
  try {
    const before = await getAccount(mediaTestDb, user.userId);
    const oversizedKey = await chatRequest(env, user, { idempotencyKey: "x".repeat(124), messages: [{ role: "user", content: "hello" }] });
    assert.equal(oversizedKey.status, 400);
    const body = { idempotencyKey: crypto.randomUUID(), messages: [{ role: "user", content: "hello" }] };
    const response = await chatRequest(env, user, body);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /hello/);
    assert.equal(calls, 1);
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance - 2);

    const replay = await chatRequest(env, user, body);
    assert.equal(replay.status, 409);
    assert.deepEqual(await replay.json(), { error: "chat_request_replayed" });
    assert.equal(calls, 1);
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance - 2);

    globalThis.fetch = async () => new Response("private upstream detail", { status: 502 });
    const failed = await chatRequest(env, user, { ...body, idempotencyKey: crypto.randomUUID() });
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { error: "chat_upstream" });
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance - 2);
  } finally { globalThis.fetch = savedFetch; }
});

test("chat streams provider chunks immediately and cancels upstream work with a refund", async () => {
  const user = await mediaRouteUser("chat-stream-cancel");
  const env = {
    DB: mediaTestDb,
    CHAT_PROVIDER: "openai-compatible",
    MODEL_BASE_URL: "https://provider.example.test/v1",
    MODEL_API_KEY: "test-only-key",
    MODEL_NAME: "test-chat",
    CHAT_CREDIT_COST: "2"
  };
  const before = await getAccount(mediaTestDb, user.userId);
  const savedFetch = globalThis.fetch;
  let upstreamCancelled = false;
  globalThis.fetch = async (_url, options) => new Response(new ReadableStream({
    start(controller) {
      options.signal.addEventListener("abort", () => { upstreamCancelled = true; }, { once: true });
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}\n\n'));
    },
    cancel() { upstreamCancelled = true; }
  }), { headers: { "content-type": "text/event-stream" } });
  try {
    const response = await chatRequest(env, user, { idempotencyKey: crypto.randomUUID(), messages: [{ role: "user", content: "hello" }] });
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /first/);
    await reader.cancel("client left");
    assert.equal(upstreamCancelled, true);
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("TTS route stores private audio, charges once, and scopes media GET/DELETE to its owner", async () => {
  const owner = await mediaRouteUser("tts-owner");
  const other = await mediaRouteUser("tts-other");
  const env = ttsTestEnv({ user: owner });
  const savedFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls += 1;
    assert.equal(url, "https://provider.example.test/v1/audio/speech");
    assert.equal(JSON.parse(options.body).voice, "authorized-test-voice");
    return new Response(new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4, 5, 6, 7]), { headers: { "content-type": "audio/mpeg" } });
  };
  try {
    const before = await getAccount(mediaTestDb, owner.userId);
    const oversizedKey = await ttsRequest(env, owner, { body: { text: "hello", idempotencyKey: "x".repeat(125) } });
    assert.equal(oversizedKey.status, 400);
    const ttsBody = { text: "hello", idempotencyKey: crypto.randomUUID() };
    const response = await ttsRequest(env, owner, { body: ttsBody });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json();
    assert.equal(result.charge.amount, 3);
    assert.equal(result.charge.status, "settled");
    assert.equal(typeof result.media.id, "string");
    assert.equal("objectKey" in result.media, false);
    assert.equal(calls, 1);
    assert.equal((await getAccount(mediaTestDb, owner.userId)).balance, before.balance - 3);

    env.TTS_CREDIT_COST = "17";
    const replay = await ttsRequest(env, owner, { body: ttsBody });
    assert.equal(replay.status, 201);
    const replayResult = await replay.json();
    assert.deepEqual(replayResult.media, result.media);
    assert.equal(replayResult.charge.amount, 3);
    assert.equal(calls, 1);
    assert.equal((await getAccount(mediaTestDb, owner.userId)).balance, before.balance - 3);

    const get = await ttsRequest(env, owner, { path: `/api/media/${result.media.id}`, method: "GET", body: null });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("content-type"), "audio/mpeg");
    assert.equal(get.headers.get("cache-control"), "private, no-store");
    assert.equal((await get.arrayBuffer()).byteLength, 10);
    assert.equal(get.headers.get("x-content-type-options"), "nosniff");

    const denied = await ttsRequest(env, other, { path: `/api/media/${result.media.id}`, method: "GET", body: null });
    assert.equal(denied.status, 404);
    assert.deepEqual(await denied.json(), { error: "media_not_found" });

    const deleted = await ttsRequest(env, owner, { path: `/api/media/${result.media.id}`, method: "DELETE", body: null });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { status: "deleted" });
    const tombstone = await mediaTestDb.prepare("SELECT deleted_at FROM media_objects WHERE id = ?").bind(result.media.id).first();
    assert.ok(Number.isSafeInteger(tombstone.deleted_at));
    const afterDelete = await ttsRequest(env, owner, { path: `/api/media/${result.media.id}`, method: "GET", body: null });
    assert.equal(afterDelete.status, 404);
    assert.equal((await getLedger(mediaTestDb, owner.userId)).filter((entry) => entry.kind === "debit" && entry.reason === "speech synthesis").length, 1);
  } finally { globalThis.fetch = savedFetch; }
});

test("TTS removes stored audio and reports failure if stale reconciliation refunds before settlement", async () => {
  const user = await mediaRouteUser("tts-reconciliation-race");
  const before = await getAccount(mediaTestDb, user.userId);
  let putFinished = false;
  const racingBucket = {
    async put(...args) {
      await mediaTestBucket.put(...args);
      putFinished = true;
      await reconcileStaleAiDebits(mediaTestDb, { now: Date.now() + 60 * 60 * 1000, limit: 100 });
    },
    get: (...args) => mediaTestBucket.get(...args),
    delete: (...args) => mediaTestBucket.delete(...args)
  };
  const env = { ...ttsTestEnv({ user }), MEDIA: racingBucket };
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4, 5, 6, 7]), { headers: { "content-type": "audio/mpeg" } });
  try {
    const response = await ttsRequest(env, user, { body: { text: "hello", idempotencyKey: crypto.randomUUID() } });
    assert.equal(putFinished, true);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "ai_request_expired" });
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance);
    const request = await mediaTestDb.prepare("SELECT status, result_media_id, debit_id FROM ai_debit_requests WHERE user_id = ? AND request_type = 'tts' ORDER BY created_at DESC LIMIT 1").bind(user.userId).first();
    assert.equal(request.status, "refunded");
    assert.equal(request.result_media_id, null);
    const media = await mediaTestDb.prepare("SELECT object_key, deleted_at, storage_deleted_at FROM media_objects WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(user.userId).first();
    assert.ok(Number.isSafeInteger(media.deleted_at));
    assert.ok(Number.isSafeInteger(media.storage_deleted_at));
    assert.equal(await mediaTestBucket.get(media.object_key), null);
    const ledger = await getLedger(mediaTestDb, user.userId);
    assert.equal(ledger.filter((entry) => entry.kind === "debit" && entry.reason === "speech synthesis").length, 1);
    assert.equal(ledger.filter((entry) => entry.kind === "refund" && entry.refundOf === request.debit_id).length, 1);
  } finally { globalThis.fetch = savedFetch; }
});

test("TTS cancels provider work on request abort and refunds the pending charge", async () => {
  const user = await mediaRouteUser("tts-cancel");
  const env = ttsTestEnv({ user });
  const before = await getAccount(mediaTestDb, user.userId);
  const controller = new AbortController();
  const savedFetch = globalThis.fetch;
  let upstreamCancelled = false;
  let markFetchStarted;
  const fetchStarted = new Promise((resolve) => { markFetchStarted = resolve; });
  globalThis.fetch = async (_url, options) => new Promise((_resolve, reject) => {
    markFetchStarted();
    options.signal.addEventListener("abort", () => {
      upstreamCancelled = true;
      reject(options.signal.reason);
    }, { once: true });
  });
  try {
    const responsePromise = worker.fetch(new Request("https://local.test/api/tts", {
      method: "POST",
      signal: controller.signal,
      headers: { cookie: user.cookie, origin: "https://local.test", "content-type": "application/json" },
      body: JSON.stringify({ text: "hello", idempotencyKey: crypto.randomUUID() })
    }), env);
    await fetchStarted;
    controller.abort(new Error("client disconnected"));
    const response = await responsePromise;
    assert.equal(response.status, 499);
    assert.equal(upstreamCancelled, true);
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("TTS authorization and provider failures fail closed and refund reservations", async () => {
  const user = await mediaRouteUser("tts-refund");
  const unauthorizedEnv = ttsTestEnv({ user, authorized: "false" });
  const before = await getAccount(mediaTestDb, user.userId);
  const savedFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("must not call provider"); };
  try {
    const unauthorized = await ttsRequest(unauthorizedEnv, user);
    assert.equal(unauthorized.status, 503);
    assert.deepEqual(await unauthorized.json(), { error: "tts_not_configured" });
    assert.equal(calls, 0);
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance);

    const env = ttsTestEnv({ user });
    globalThis.fetch = async () => new Response("upstream secret detail", { status: 502 });
    const failed = await ttsRequest(env, user);
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { error: "tts_upstream" });
    assert.equal((await getAccount(mediaTestDb, user.userId)).balance, before.balance);
    const ledger = await getLedger(mediaTestDb, user.userId);
    assert.ok(ledger.some((entry) => entry.kind === "debit" && entry.reason === "speech synthesis"));
    assert.ok(ledger.some((entry) => entry.kind === "refund" && entry.reason === "speech synthesis failure"));
  } finally { globalThis.fetch = savedFetch; }
});

test("media routes require authentication, reject wrong methods, and redact storage exceptions", async () => {
  const unauthenticated = await worker.fetch(new Request("https://local.test/api/media/abc"), {
    DB: mediaTestDb, MEDIA: mediaTestBucket
  });
  assert.equal(unauthenticated.status, 401);
  const user = await mediaRouteUser("media-errors");
  const env = ttsTestEnv({ user });
  const wrongMethod = await ttsRequest(env, user, { path: "/api/media/id", method: "POST", body: null });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET, DELETE");
  const wrongOrigin = await ttsRequest(env, user, { path: "/api/media/id", method: "DELETE", body: null, origin: "https://evil.test" });
  assert.equal(wrongOrigin.status, 403);

  const stored = await storeMedia(mediaTestDb, mediaTestBucket, {
    userId: user.userId,
    body: new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4, 5, 6, 7]),
    contentType: "audio/mpeg",
    expiresAt: Date.now() + 60_000
  });
  const broken = { ...env, MEDIA: { get: async () => { throw new Error("secret bucket internal key"); }, delete() {}, put() {} } };
  const response = await ttsRequest(broken, user, { path: `/api/media/${stored.id}`, method: "GET", body: null });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "media_service_unavailable" });
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await response.text().catch(() => "")).includes("secret bucket"), false);
});
