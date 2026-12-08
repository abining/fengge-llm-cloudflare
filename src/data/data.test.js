import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { MAX_CREDITS, claimAiRequest, claimOtpSend, createChallenge, consumeChallenge, getUserByEmail, getSession, revokeSession, revokeUserSessions, setUserStatus, creditAccount, debitAccount, refundAccount, getAccount, getLedger, reserveAiDebit, completeAiDebit, reconcileStaleAiDebits } from "./index.js";
import worker from "../worker.js";

const NOW = 1_800_000_000_000;
const digest = (text) => createHash("sha256").update(text).digest("hex");
const codeDigest = createHmac("sha256", randomBytes(32)).update("123456").digest("hex");
let mf;
let db;
let persistence;

before(async () => {
  persistence = await mkdtemp(join(tmpdir(), "fengge-d1-tests-"));
  const options = convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('D1 test harness'); } }",
    compatibilityDate: "2026-12-07",
    d1Databases: { DB: "isolated-core-tests" }
  });
  mf = new Miniflare({ ...options, resourcePersistencePath: persistence, telemetry: { enabled: false } });
  db = await mf.getD1Database("DB");
  const migrationDirectory = new URL("../../migrations/", import.meta.url);
  const migrations = (await readdir(migrationDirectory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrations) {
    const migration = await readFile(new URL(file, migrationDirectory), "utf8");
    if (file === "0001_initial.sql") {
      await db.batch(migration.split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
    } else {
      for (const statement of migration.split(/\n\s*\n/).map((sql) => sql.trim()).filter(Boolean)) await db.prepare(statement).run();
    }
  }
});

after(async () => {
  if (mf) await mf.dispose();
  if (persistence) await rm(persistence, { recursive: true, force: true });
});

async function register(label, { now = NOW, sessionTokenHash = digest(crypto.randomUUID()), welcomeCredits = 0 } = {}) {
  const email = `${label}-${crypto.randomUUID()}@example.test`;
  const challenge = await createChallenge(db, { email, purpose: "register", codeDigest, expiresAt: now + 60_000, now });
  const auth = await consumeChallenge(db, { challengeId: challenge.id, codeDigest, sessionTokenHash, sessionExpiresAt: now + 3_600_000, welcomeCredits, now });
  assert.ok(auth);
  return { ...auth, sessionTokenHash, challenge };
}

test("registration grants welcome credits once and records a balanced ledger entry", async () => {
  const auth = await register("welcome", { welcomeCredits: 10 });
  await assertBalance(auth.user.id, 10);
  const entries = await getLedger(db, auth.user.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "credit");
  assert.equal(entries[0].reason, "welcome credits");

  const login = await createChallenge(db, { email: auth.user.email, purpose: "login", codeDigest, expiresAt: NOW + 60_000, now: NOW });
  const loggedIn = await consumeChallenge(db, { challengeId: login.id, codeDigest, sessionTokenHash: digest(crypto.randomUUID()), sessionExpiresAt: NOW + 3_600_000, welcomeCredits: 10, now: NOW });
  assert.ok(loggedIn);
  await assertBalance(auth.user.id, 10);
  assert.equal((await getLedger(db, auth.user.id)).length, 1);
});

async function assertBalance(userId, expected) {
  assert.equal((await getAccount(db, userId)).balance, expected);
  const row = await db.prepare("SELECT coalesce(sum(delta), 0) AS total, min(balance_after) AS minimum FROM ledger WHERE user_id = ?").bind(userId).first();
  assert.equal(row.total, expected, "ledger sum must equal the current account balance");
  assert.ok(row.minimum === null || row.minimum >= 0);
}

test("OTP email sends enforce a serialized cooldown and hourly quota", async () => {
  const email = `otp-limit-${crypto.randomUUID()}@example.test`;
  assert.equal(await claimOtpSend(db, { email, requestId: crypto.randomUUID(), now: NOW }), true);
  assert.equal(await claimOtpSend(db, { email, requestId: crypto.randomUUID(), now: NOW + 59_999 }), false);
  for (let send = 1; send < 5; send++) {
    assert.equal(await claimOtpSend(db, { email, requestId: crypto.randomUUID(), now: NOW + send * 60_000 }), true);
  }
  assert.equal(await claimOtpSend(db, { email, requestId: crypto.randomUUID(), now: NOW + 5 * 60_000 }), false);
  assert.equal(await claimOtpSend(db, { email, requestId: crypto.randomUUID(), now: NOW + 60 * 60_000 }), true);
});

test("chat request quota serializes concurrent calls and resets after one hour", async () => {
  const user = await register("chat-rate-limit");
  const results = await Promise.all(Array.from({ length: 40 }, () => claimAiRequest(db, {
    userId: user.user.id, requestId: crypto.randomUUID(), now: NOW
  })));
  assert.equal(results.filter(Boolean).length, 30);
  assert.equal(await claimAiRequest(db, { userId: user.user.id, requestId: crypto.randomUUID(), now: NOW + 59 * 60_000 }), false);
  assert.equal(await claimAiRequest(db, { userId: user.user.id, requestId: crypto.randomUUID(), now: NOW + 60 * 60_000 }), true);
});

test("email authentication route creates a session cookie, returns the user, and logs out", async () => {
  const savedFetch = globalThis.fetch;
  let sentCode;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    sentCode = JSON.parse(options.body).text.match(/\d{6}/)[0];
    return new Response("{}", { status: 200 });
  };
  const env = {
    DB: db,
    OTP_SECRET: "test-only-secret-that-is-at-least-32-characters",
    RESEND_API_KEY: "test-only-key",
    EMAIL_FROM: "noreply@example.test",
    WELCOME_CREDIT_TENTHS: "100",
    ASSETS: { fetch: () => new Response("asset") }
  };
  try {
    const challengeResponse = await worker.fetch(new Request("https://app.example.test/api/auth/challenges", {
      method: "POST", headers: { "content-type": "application/json", origin: "https://app.example.test" },
      body: JSON.stringify({ email: `Route-${crypto.randomUUID()}@example.test`, purpose: "register" })
    }), env);
    assert.equal(challengeResponse.status, 202);
    const { challengeId } = await challengeResponse.json();
    assert.ok(challengeId);
    assert.match(sentCode, /^\d{6}$/);

    const sessionResponse = await worker.fetch(new Request("https://app.example.test/api/auth/session", {
      method: "POST", headers: { "content-type": "application/json", origin: "https://app.example.test" },
      body: JSON.stringify({ challengeId, code: sentCode })
    }), env);
    assert.equal(sessionResponse.status, 201);
    const { user } = await sessionResponse.json();
    assert.equal(user.email.startsWith("route-"), true);
    const cookie = sessionResponse.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
    assert.equal(cookie.includes(user.email), false);

    const me = await worker.fetch(new Request("https://app.example.test/api/auth/me", { headers: { cookie: cookie.split(";")[0] } }), env);
    assert.equal(me.status, 200);
    assert.equal((await me.json()).user.id, user.id);

    const ownAccount = await worker.fetch(new Request("https://app.example.test/api/account", { headers: { cookie: cookie.split(";")[0] } }), env);
    assert.equal(ownAccount.status, 200);
    assert.equal((await ownAccount.json()).account.balance, 10);
    assert.equal((await getLedger(db, user.id))[0].reason, "welcome credits");
    const denied = await worker.fetch(new Request("https://app.example.test/api/admin/users/00000000-0000-4000-8000-000000000000/ledger", { headers: { cookie: cookie.split(";")[0] } }), env);
    assert.equal(denied.status, 403);

    const target = await register("admin-adjustment-target");
    env.ADMIN_EMAILS = user.email;
    const adjustmentRequest = () => worker.fetch(new Request("https://app.example.test/api/admin/credits", {
      method: "POST", headers: { cookie: cookie.split(";")[0], origin: "https://app.example.test", "content-type": "application/json" },
      body: JSON.stringify({ userId: target.user.id, operation: "credit", amount: 25, idempotencyKey: "admin-credit-001", reason: "support adjustment" })
    }), env);
    const adjustment = await adjustmentRequest();
    assert.equal(adjustment.status, 200);
    assert.equal((await adjustment.json()).entry.actorUserId, user.id);
    const replay = await adjustmentRequest();
    assert.equal((await replay.json()).entry.replayed, true);
    assert.equal((await getAccount(db, target.user.id)).balance, 25);

    const logout = await worker.fetch(new Request("https://app.example.test/api/auth/logout", {
      method: "POST", headers: { cookie: cookie.split(";")[0], origin: "https://app.example.test" }
    }), env);
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
    const afterLogout = await worker.fetch(new Request("https://app.example.test/api/auth/me", { headers: { cookie: cookie.split(";")[0] } }), env);
    assert.equal(afterLogout.status, 401);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("registration atomically creates a normalized user, zero-balance account and hashed session", async () => {
  const email = `  REGISTER-${crypto.randomUUID()}@EXAMPLE.TEST  `;
  const challenge = await createChallenge(db, { email, purpose: "register", codeDigest, expiresAt: NOW + 60_000, now: NOW });
  const tokenHash = digest(crypto.randomUUID());
  const auth = await consumeChallenge(db, { challengeId: challenge.id, codeDigest, sessionTokenHash: tokenHash, sessionExpiresAt: NOW + 3_600_000, now: NOW });
  assert.equal(auth.user.email, email.trim().toLowerCase());
  assert.equal(auth.user.role, "user");
  assert.equal((await getUserByEmail(db, email)).id, auth.user.id);
  assert.equal((await getSession(db, tokenHash, { now: NOW })).user.id, auth.user.id);
  assert.equal("tokenHash" in auth.session, false);
  await assertBalance(auth.user.id, 0);
});

test("a valid challenge has only one winner under concurrent consumption", async () => {
  const email = `challenge-race-${crypto.randomUUID()}@example.test`;
  const challenge = await createChallenge(db, { email, purpose: "register", codeDigest, expiresAt: NOW + 60_000, now: NOW });
  const responses = await Promise.all(Array.from({ length: 12 }, () => consumeChallenge(db, {
    challengeId: challenge.id, codeDigest, sessionTokenHash: digest(crypto.randomUUID()), sessionExpiresAt: NOW + 3_600_000, now: NOW
  })));
  assert.equal(responses.filter(Boolean).length, 1);
  const row = await db.prepare("SELECT attempts, consumed_at FROM auth_challenges WHERE id = ?").bind(challenge.id).first();
  assert.equal(row.attempts, 1);
  assert.equal(row.consumed_at, NOW);
});

test("wrong codes exhaust a bounded attempt budget and expired codes fail", async () => {
  const challenge = await createChallenge(db, { email: `wrong-${crypto.randomUUID()}@example.test`, purpose: "register", codeDigest, maxAttempts: 3, expiresAt: NOW + 60_000, now: NOW });
  const attempt = (value, now = NOW) => consumeChallenge(db, { challengeId: challenge.id, codeDigest: value, sessionTokenHash: digest(crypto.randomUUID()), sessionExpiresAt: now + 3_600_000, now });
  const failures = await Promise.all(Array.from({ length: 8 }, () => attempt(digest("wrong-code"))));
  assert.ok(failures.every((value) => value === null));
  assert.equal((await db.prepare("SELECT attempts FROM auth_challenges WHERE id = ?").bind(challenge.id).first()).attempts, 3);
  assert.equal(await attempt(codeDigest), null);
  const expired = await createChallenge(db, { email: `expired-${crypto.randomUUID()}@example.test`, purpose: "register", codeDigest, expiresAt: NOW + 1, now: NOW });
  assert.equal(await consumeChallenge(db, { challengeId: expired.id, codeDigest, sessionTokenHash: digest("expired-token"), sessionExpiresAt: NOW + 3_600_000, now: NOW + 1 }), null);
});

test("issuing a replacement challenge invalidates the earlier code", async () => {
  const email = `replacement-${crypto.randomUUID()}@example.test`;
  const input = { email, purpose: "register", codeDigest, expiresAt: NOW + 60_000, now: NOW };
  const old = await createChallenge(db, input);
  const replacement = await createChallenge(db, input);
  const consume = (id) => consumeChallenge(db, { challengeId: id, codeDigest, sessionTokenHash: digest(crypto.randomUUID()), sessionExpiresAt: NOW + 3_600_000, now: NOW });
  assert.equal(await consume(old.id), null);
  assert.ok(await consume(replacement.id));
});

test("a session insert constraint failure rolls back the challenge claim and new user", async () => {
  const existing = await register("existing-session");
  const email = `rollback-${crypto.randomUUID()}@example.test`;
  const challenge = await createChallenge(db, { email, purpose: "register", codeDigest, expiresAt: NOW + 60_000, now: NOW });
  const input = { challengeId: challenge.id, codeDigest, sessionTokenHash: existing.sessionTokenHash, sessionExpiresAt: NOW + 3_600_000, now: NOW };
  await assert.rejects(consumeChallenge(db, input), /UNIQUE constraint failed/);
  assert.equal(await getUserByEmail(db, email), null);
  const row = await db.prepare("SELECT attempts, consumed_at FROM auth_challenges WHERE id = ?").bind(challenge.id).first();
  assert.deepEqual(row, { attempts: 0, consumed_at: null });
  assert.ok(await consumeChallenge(db, { ...input, sessionTokenHash: digest(crypto.randomUUID()) }));
});

test("login never creates an unknown account or a duplicate registered account", async () => {
  const original = await register("known-login");
  const challenge = await createChallenge(db, { email: original.user.email, purpose: "login", codeDigest, expiresAt: NOW + 60_000, now: NOW });
  const loggedIn = await consumeChallenge(db, { challengeId: challenge.id, codeDigest, sessionTokenHash: digest(crypto.randomUUID()), sessionExpiresAt: NOW + 3_600_000, now: NOW });
  assert.equal(loggedIn.user.id, original.user.id);
  const unknown = await createChallenge(db, { email: `unknown-${crypto.randomUUID()}@example.test`, purpose: "login", codeDigest, expiresAt: NOW + 60_000, now: NOW });
  assert.equal(await consumeChallenge(db, { challengeId: unknown.id, codeDigest, sessionTokenHash: digest(crypto.randomUUID()), sessionExpiresAt: NOW + 3_600_000, now: NOW }), null);
  assert.equal(await getUserByEmail(db, unknown.email), null);
  const duplicate = await createChallenge(db, { email: original.user.email, purpose: "register", codeDigest, expiresAt: NOW + 60_000, now: NOW });
  assert.equal(await consumeChallenge(db, { challengeId: duplicate.id, codeDigest, sessionTokenHash: digest(crypto.randomUUID()), sessionExpiresAt: NOW + 3_600_000, now: NOW }), null);
});

test("expired, revoked and disabled-user sessions fail authentication", async () => {
  const auth = await register("sessions");
  assert.ok(await getSession(db, auth.sessionTokenHash, { now: NOW }));
  assert.equal(await getSession(db, auth.sessionTokenHash, { now: auth.session.expiresAt }), null);
  assert.equal(await revokeSession(db, auth.sessionTokenHash, { now: NOW + 1 }), true);
  assert.equal(await revokeSession(db, auth.sessionTokenHash, { now: NOW + 1 }), false);
  assert.equal(await getSession(db, auth.sessionTokenHash, { now: NOW + 1 }), null);
  const disabled = await register("disabled");
  assert.equal(await setUserStatus(db, disabled.user.id, "disabled", { now: NOW + 1 }), true);
  assert.equal(await getSession(db, disabled.sessionTokenHash, { now: NOW + 1 }), null);
  await setUserStatus(db, disabled.user.id, "active", { now: NOW + 2 });
  assert.equal(await getSession(db, disabled.sessionTokenHash, { now: NOW + 2 }), null, "re-enabling a user must not resurrect revoked sessions");
  const revoked = await register("revoke-all");
  assert.equal(await revokeUserSessions(db, revoked.user.id, { now: NOW + 1 }), 1);
  assert.equal(await getSession(db, revoked.sessionTokenHash, { now: NOW + 1 }), null);
});

test("credit amounts reject fractions, unsafe numbers, zero and negatives", async () => {
  const { user } = await register("amounts");
  for (const amount of [0, -1, 1.5, NaN, Infinity, "2", Number.MAX_SAFE_INTEGER, MAX_CREDITS + 1]) {
    await assert.rejects(creditAccount(db, { userId: user.id, amount, idempotencyKey: crypto.randomUUID(), reason: "invalid", now: NOW }), { code: "invalid_input" });
  }
  await creditAccount(db, { userId: user.id, amount: MAX_CREDITS, idempotencyKey: "maximum", reason: "test allocation", now: NOW });
  await assert.rejects(creditAccount(db, { userId: user.id, amount: 1, idempotencyKey: "overflow", reason: "test allocation", now: NOW }), { code: "balance_limit_exceeded" });
  await assertBalance(user.id, MAX_CREDITS);
  await assert.rejects(db.prepare("UPDATE accounts SET balance = -1 WHERE user_id = ?").bind(user.id).run(), /CHECK constraint failed/);
  await assert.rejects(db.prepare("UPDATE accounts SET balance = 0.5 WHERE user_id = ?").bind(user.id).run(), /CHECK constraint failed/);
});

test("concurrent duplicate requests credit and debit only once", async () => {
  const { user } = await register("idempotency");
  const grant = { userId: user.id, amount: 100, idempotencyKey: "initial-grant", reason: "test allocation", now: NOW };
  const credits = await Promise.all(Array.from({ length: 16 }, () => creditAccount(db, grant)));
  assert.equal(new Set(credits.map((entry) => entry.id)).size, 1);
  assert.equal(credits.filter((entry) => !entry.replayed).length, 1);
  const charge = { userId: user.id, amount: 13, idempotencyKey: "request-1", reason: "test request", now: NOW };
  const debits = await Promise.all(Array.from({ length: 16 }, () => debitAccount(db, charge)));
  assert.equal(new Set(debits.map((entry) => entry.id)).size, 1);
  assert.equal(debits.filter((entry) => !entry.replayed).length, 1);
  await assertBalance(user.id, 87);
  await assert.rejects(debitAccount(db, { ...charge, amount: 14 }), { code: "idempotency_conflict" });
  await assert.rejects(debitAccount(db, { ...charge, reason: "different request" }), { code: "idempotency_conflict" });
  await assert.rejects(creditAccount(db, { ...charge }), { code: "idempotency_conflict" });
  await assertBalance(user.id, 87);
});

test("distinct concurrent debit requests cannot overdraw and ledger remains balanced", async () => {
  const { user } = await register("concurrent-debits");
  await creditAccount(db, { userId: user.id, amount: 100, idempotencyKey: "initial", reason: "test allocation", now: NOW });
  const outcomes = await Promise.allSettled(Array.from({ length: 30 }, (_, index) => debitAccount(db, {
    userId: user.id, amount: 7, idempotencyKey: `debit-${index}`, reason: "concurrency test", now: NOW
  })));
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 14);
  const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
  assert.equal(rejected.length, 16);
  assert.ok(rejected.every((outcome) => outcome.reason.code === "insufficient_credits"));
  await assertBalance(user.id, 2);
  assert.equal((await getLedger(db, user.id)).length, 15);
});

test("an insufficient debit can be retried after a grant without a phantom ledger row", async () => {
  const { user } = await register("insufficient-retry");
  const charge = { userId: user.id, amount: 10, idempotencyKey: "pending", reason: "test request", now: NOW };
  await assert.rejects(debitAccount(db, charge), { code: "insufficient_credits" });
  assert.equal((await getLedger(db, user.id)).length, 0);
  await creditAccount(db, { userId: user.id, amount: 10, idempotencyKey: "fund", reason: "test allocation", now: NOW });
  assert.equal((await debitAccount(db, charge)).replayed, false);
  await assertBalance(user.id, 0);
});

test("refunds restore exactly one debit once, including concurrent requests", async () => {
  const { user } = await register("refund");
  await creditAccount(db, { userId: user.id, amount: 30, idempotencyKey: "initial", reason: "test allocation", now: NOW });
  const debit = await debitAccount(db, { userId: user.id, amount: 12, idempotencyKey: "charge", reason: "test request", now: NOW });
  const input = { userId: user.id, debitId: debit.id, idempotencyKey: "refund", reason: "provider failure", now: NOW };
  const results = await Promise.all(Array.from({ length: 12 }, () => refundAccount(db, input)));
  assert.equal(new Set(results.map((entry) => entry.id)).size, 1);
  assert.equal(results.filter((entry) => !entry.replayed).length, 1);
  assert.equal(results[0].delta, 12);
  await assert.rejects(refundAccount(db, { ...input, idempotencyKey: "another-refund" }), { code: "already_refunded" });
  const another = await register("cross-account");
  await assert.rejects(refundAccount(db, { ...input, userId: another.user.id }), { code: "debit_not_found" });
  await assertBalance(user.id, 30);
  await assertBalance(another.user.id, 0);
});

test("different refund keys racing for one debit cannot refund twice", async () => {
  const { user } = await register("refund-race");
  await creditAccount(db, { userId: user.id, amount: 20, idempotencyKey: "initial", reason: "test allocation", now: NOW });
  const debit = await debitAccount(db, { userId: user.id, amount: 20, idempotencyKey: "charge", reason: "test request", now: NOW });
  const outcomes = await Promise.allSettled(Array.from({ length: 12 }, (_, index) => refundAccount(db, {
    userId: user.id, debitId: debit.id, idempotencyKey: `refund-${index}`, reason: "provider failure", now: NOW
  })));
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
  assert.equal(rejected.length, 11);
  assert.ok(rejected.every((outcome) => outcome.reason.code === "already_refunded"));
  await assertBalance(user.id, 20);
  assert.equal((await getLedger(db, user.id)).length, 3);
});

test("AI debit reservation replay remains linked to one charge and stale cleanup refunds once", async () => {
  const { user } = await register("ai-recovery-race");
  await creditAccount(db, { userId: user.id, amount: 50, idempotencyKey: "ai-recovery-fund", reason: "test allocation", now: NOW });
  const charge = { userId: user.id, amount: 11, idempotencyKey: "chat:recover-me", reason: "chat completion", requestType: "chat", now: NOW };
  const reservations = await Promise.all(Array.from({ length: 12 }, () => reserveAiDebit(db, charge)));
  assert.equal(new Set(reservations.map((entry) => entry.id)).size, 1);
  assert.equal(reservations.filter((entry) => !entry.replayed).length, 1);
  assert.ok(reservations.every((entry) => entry.request.status === "pending"));
  await assertBalance(user.id, 39);

  const cleanupTime = NOW + 15 * 60_000;
  const outcomes = await Promise.all([
    ...Array.from({ length: 8 }, () => reconcileStaleAiDebits(db, { now: cleanupTime, limit: 10 })),
    ...Array.from({ length: 8 }, () => reserveAiDebit(db, { ...charge, now: cleanupTime }))
  ]);
  assert.equal(outcomes.filter((entry) => "refunded" in entry).reduce((sum, entry) => sum + entry.refunded, 0), 1);
  const replay = await reserveAiDebit(db, { ...charge, now: cleanupTime + 1 });
  assert.equal(replay.replayed, true);
  assert.equal(replay.request.status, "refunded");
  const lateCompletion = await completeAiDebit(db, { userId: user.id, idempotencyKey: charge.idempotencyKey, now: cleanupTime + 2 });
  assert.equal(lateCompletion.status, "refunded");
  assert.equal(lateCompletion.completed, false);
  await assertBalance(user.id, 50);
  assert.equal((await getLedger(db, user.id)).filter((entry) => entry.kind === "debit").length, 1);
  assert.equal((await getLedger(db, user.id)).filter((entry) => entry.kind === "refund" && entry.refundOf === replay.id).length, 1);
});

test("completion prevents stale reconciliation and bounded cleanup leaves later rows pending", async () => {
  const { user } = await register("ai-recovery-complete");
  await creditAccount(db, { userId: user.id, amount: 30, idempotencyKey: "ai-complete-fund", reason: "test allocation", now: NOW });
  const completed = await reserveAiDebit(db, { userId: user.id, amount: 5, idempotencyKey: "tts:complete", reason: "text to speech", requestType: "tts", now: NOW });
  assert.equal((await completeAiDebit(db, { userId: user.id, idempotencyKey: "tts:complete", now: NOW + 1 })).status, "completed");
  const pending = await reserveAiDebit(db, { userId: user.id, amount: 7, idempotencyKey: "tts:pending", reason: "text to speech", requestType: "tts", now: NOW + 1 });
  const bounded = await reconcileStaleAiDebits(db, { now: NOW + 15 * 60_000 + 1, limit: 1 });
  assert.equal(bounded.scanned, 1);
  assert.equal(bounded.refunded, 1);
  assert.equal((await reserveAiDebit(db, { userId: user.id, amount: 5, idempotencyKey: "tts:complete", reason: "text to speech", requestType: "tts", now: NOW + 16 * 60_000 })).request.status, "completed");
  assert.equal((await reserveAiDebit(db, { userId: user.id, amount: 7, idempotencyKey: "tts:pending", reason: "text to speech", requestType: "tts", now: NOW + 16 * 60_000 })).request.status, "refunded");
  await assertBalance(user.id, 30 - 5);
  assert.ok(completed.id);
  assert.ok(pending.id);
});

test("ordinary failure refunds move the durable AI reservation to refunded", async () => {
  const { user } = await register("ai-recovery-failure");
  await creditAccount(db, { userId: user.id, amount: 10, idempotencyKey: "ai-failure-fund", reason: "test allocation", now: NOW });
  const reservation = await reserveAiDebit(db, { userId: user.id, amount: 4, idempotencyKey: "chat:failure", reason: "chat completion", requestType: "chat", now: NOW });
  await refundAccount(db, { userId: user.id, debitId: reservation.id, idempotencyKey: "chat-failure-refund", reason: "provider failure", now: NOW + 1 });
  const replay = await reserveAiDebit(db, { userId: user.id, amount: 4, idempotencyKey: "chat:failure", reason: "chat completion", requestType: "chat", now: NOW + 2 });
  assert.equal(replay.request.status, "refunded");
  await assertBalance(user.id, 10);
});

test("disabled accounts reject new credit mutations and ledger pagination is scoped", async () => {
  const { user } = await register("disabled-account");
  for (let index = 0; index < 4; index++) {
    await creditAccount(db, { userId: user.id, amount: 1, idempotencyKey: `grant-${index}`, reason: "test allocation", now: NOW + index });
  }
  const first = await getLedger(db, user.id, { limit: 2 });
  const second = await getLedger(db, user.id, { limit: 2, before: first[1] });
  assert.equal(new Set([...first, ...second].map((entry) => entry.id)).size, 4);
  await setUserStatus(db, user.id, "disabled", { now: NOW + 10 });
  await assert.rejects(debitAccount(db, { userId: user.id, amount: 1, idempotencyKey: "disabled-debit", reason: "test request", now: NOW + 10 }), { code: "account_disabled" });
  await assertBalance(user.id, 4);
});
