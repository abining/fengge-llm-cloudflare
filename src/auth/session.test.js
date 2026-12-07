import test from "node:test";
import assert from "node:assert/strict";
import { clearSessionCookie, createOtp, newSessionToken, otpDigest, readCookie, sessionCookie, sessionTokenHash } from "./session.js";

test("OTP uses six numeric digits and HMAC digests differ by code", async () => {
  const code = createOtp();
  assert.match(code, /^\d{6}$/);
  assert.equal((await otpDigest(code, "a sufficiently long test-only secret" )).length, 64);
  assert.notEqual(await otpDigest(code, "a sufficiently long test-only secret"), await otpDigest("000000", "a sufficiently long test-only secret"));
  await assert.rejects(otpDigest(code, "short"), TypeError);
});

test("session tokens are high entropy, stored as hashes and parsed from cookies", async () => {
  const first = await newSessionToken();
  const second = await newSessionToken();
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(first.tokenHash, /^[a-f0-9]{64}$/);
  assert.equal(await sessionTokenHash(first.token), first.tokenHash);
  assert.notEqual(first.token, second.token);
  assert.equal(await sessionTokenHash("invalid"), null);
  const request = new Request("https://example.test/", { headers: { cookie: `x=1; __Host-fengge_session=${first.token}` } });
  assert.equal(readCookie(request, "__Host-fengge_session"), first.token);
  assert.match(sessionCookie(first.token), /HttpOnly; Secure; SameSite=Lax/);
  assert.match(clearSessionCookie(), /Max-Age=0/);
});
