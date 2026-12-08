import { DataError, MAX_CHALLENGE_TTL_MS, MAX_SESSION_TTL_MS, normalizeEmail, publicUser, requireDigest, requireExpiry, requireText, requireTime } from "./common.js";

function requirePurpose(purpose) {
  if (purpose !== "register" && purpose !== "login") throw new DataError("invalid_input", "purpose is invalid");
  return purpose;
}

// The caller must HMAC short email codes with a server-only secret. Never store
// raw codes or plain SHA-256 digests of low-entropy codes in this table.
export async function createChallenge(db, { email, purpose, codeDigest, expiresAt, maxAttempts = 5, now = Date.now() }) {
  email = normalizeEmail(email);
  requirePurpose(purpose);
  requireDigest(codeDigest, "codeDigest");
  requireTime(now);
  requireExpiry(expiresAt, now, MAX_CHALLENGE_TTL_MS);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new DataError("invalid_input", "maxAttempts is invalid");
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("UPDATE auth_challenges SET invalidated_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL AND invalidated_at IS NULL").bind(now, email, purpose),
    db.prepare("INSERT INTO auth_challenges (id, email, purpose, code_digest, max_attempts, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, email, purpose, codeDigest, maxAttempts, now, expiresAt)
  ]);
  return { id, email, purpose, expiresAt };
}

// All writes are one D1 transaction. A random redemption id scopes subsequent
// writes to the winning attempt; concurrent consumers cannot reuse the claim.
export async function consumeChallenge(db, { challengeId, codeDigest, sessionTokenHash, sessionExpiresAt, welcomeCredits = 0, now = Date.now() }) {
  requireText(challengeId, "challengeId");
  requireDigest(codeDigest, "codeDigest");
  requireDigest(sessionTokenHash, "sessionTokenHash");
  requireTime(now);
  requireExpiry(sessionExpiresAt, now, MAX_SESSION_TTL_MS);
  if (!Number.isSafeInteger(welcomeCredits) || welcomeCredits < 0 || welcomeCredits > 1_000_000_000_000) throw new DataError("invalid_input", "welcomeCredits is invalid");
  const redemptionId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const result = await db.batch([
    db.prepare(`UPDATE auth_challenges
      SET attempts = attempts + 1,
          consumed_at = CASE WHEN code_digest = ? THEN ? ELSE NULL END,
          redemption_id = CASE WHEN code_digest = ? THEN ? ELSE NULL END
      WHERE id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
        AND created_at <= ? AND expires_at > ? AND attempts < max_attempts`)
      .bind(codeDigest, now, codeDigest, redemptionId, challengeId, now, now),
    db.prepare(`INSERT INTO users (id, email, created_at, updated_at)
      SELECT ?, email, ?, ? FROM auth_challenges
      WHERE id = ? AND redemption_id = ? AND purpose = 'register'
      ON CONFLICT(email) DO NOTHING`).bind(userId, now, now, challengeId, redemptionId),
    db.prepare(`INSERT INTO accounts (user_id, balance, created_at, updated_at)
      SELECT id, ?, ?, ? FROM users WHERE id = ?`).bind(welcomeCredits, now, now, userId),
    db.prepare(`INSERT INTO ledger (id, user_id, actor_user_id, idempotency_key, kind, delta, balance_after, reason, created_at)
      SELECT ?, u.id, u.id, ?, 'credit', ?, ?, 'welcome credits', ?
      FROM users u JOIN accounts a ON a.user_id = u.id
      WHERE u.id = ? AND u.created_at = ? AND a.created_at = ? AND ? > 0`)
      .bind(crypto.randomUUID(), `signup-welcome:${userId}`, welcomeCredits, welcomeCredits, now, userId, now, now, welcomeCredits),
    db.prepare(`INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at)
      SELECT ?, u.id, ?, ?, ? FROM users u JOIN auth_challenges c ON c.email = u.email
      WHERE c.id = ? AND c.redemption_id = ? AND u.status = 'active'
        AND (c.purpose = 'login' OR u.id = ?)`)
      .bind(sessionId, sessionTokenHash, now, sessionExpiresAt, challengeId, redemptionId, userId),
    db.prepare(`SELECT s.id AS session_id, s.created_at AS session_created_at, s.expires_at,
      u.id AS user_id, u.email, u.role, u.status, u.created_at AS user_created_at
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`).bind(sessionId)
  ]);
  const row = result[5].results[0];
  return row ? {
    user: publicUser(row),
    session: { id: row.session_id, createdAt: row.session_created_at, expiresAt: row.expires_at }
  } : null;
}

export async function getUserByEmail(db, email) {
  const row = await db.prepare("SELECT id, email, role, status, created_at FROM users WHERE email = ?").bind(normalizeEmail(email)).first();
  return row ? publicUser(row) : null;
}

export async function getUserById(db, userId) {
  const row = await db.prepare("SELECT id, email, role, status, created_at FROM users WHERE id = ?").bind(requireText(userId, "userId")).first();
  return row ? publicUser(row) : null;
}

export async function getSession(db, tokenHash, { now = Date.now() } = {}) {
  requireDigest(tokenHash, "tokenHash");
  requireTime(now);
  const row = await db.prepare(`SELECT s.id AS session_id, s.created_at AS session_created_at, s.expires_at,
    u.id AS user_id, u.email, u.role, u.status, u.created_at AS user_created_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.created_at <= ?
      AND s.expires_at > ? AND u.status = 'active'`).bind(tokenHash, now, now).first();
  return row ? {
    user: publicUser(row),
    session: { id: row.session_id, createdAt: row.session_created_at, expiresAt: row.expires_at }
  } : null;
}

export async function revokeSession(db, tokenHash, { now = Date.now() } = {}) {
  requireDigest(tokenHash, "tokenHash");
  requireTime(now);
  const result = await db.prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL AND created_at <= ?").bind(now, tokenHash, now).run();
  return result.meta.changes > 0;
}

export async function revokeUserSessions(db, userId, { now = Date.now() } = {}) {
  requireText(userId, "userId");
  requireTime(now);
  const result = await db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND created_at <= ?").bind(now, userId, now).run();
  return result.meta.changes;
}

export async function setUserStatus(db, userId, status, { now = Date.now() } = {}) {
  requireText(userId, "userId");
  requireTime(now);
  if (status !== "active" && status !== "disabled") throw new DataError("invalid_input", "status is invalid");
  const results = await db.batch([
    db.prepare("UPDATE users SET status = ?, updated_at = ? WHERE id = ? AND created_at <= ?").bind(status, now, userId, now),
    db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND created_at <= ? AND ? = 'disabled'").bind(now, userId, now, status)
  ]);
  return results[0].meta.changes > 0;
}
