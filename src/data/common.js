export const MAX_CREDITS = 1_000_000_000_000;
export const MAX_CHALLENGE_TTL_MS = 15 * 60 * 1000;
export const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class DataError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "DataError";
    this.code = code;
  }
}

export function requireText(value, name, maximum = 128) {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || value.includes("\0")) {
    throw new DataError("invalid_input", `${name} is invalid`);
  }
  return value;
}

export function normalizeEmail(value) {
  const email = requireText(value, "email", 254).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new DataError("invalid_input", "email is invalid");
  return email;
}

export function requireDigest(value, name) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new DataError("invalid_input", `${name} must be a lowercase 256-bit digest`);
  }
  return value;
}

export function requireTime(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new DataError("invalid_input", "time is invalid");
  return value;
}

export function requireExpiry(expiresAt, now, maxTtl) {
  requireTime(expiresAt);
  if (expiresAt <= now || expiresAt - now > maxTtl) throw new DataError("invalid_input", "expiry is invalid");
  return expiresAt;
}

export function requireAmount(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_CREDITS) {
    throw new DataError("invalid_input", "amount must be a positive integer within the credit limit");
  }
  return value;
}

export function publicUser(row) {
  return { id: row.user_id ?? row.id, email: row.email, role: row.role, status: row.status, createdAt: row.user_created_at ?? row.created_at };
}

export function ledgerEntry(row) {
  return {
    id: row.id,
    userId: row.user_id,
    actorUserId: row.actor_user_id,
    idempotencyKey: row.idempotency_key,
    kind: row.kind,
    delta: row.delta,
    balanceAfter: row.balance_after,
    reason: row.reason,
    refundOf: row.refund_of,
    createdAt: row.created_at
  };
}
