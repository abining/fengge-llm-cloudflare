import { DataError, MAX_CREDITS, ledgerEntry, requireAmount, requireText, requireTime } from "./common.js";

export async function getAccount(db, userId) {
  const row = await db.prepare("SELECT user_id, balance, created_at, updated_at FROM accounts WHERE user_id = ?").bind(requireText(userId, "userId")).first();
  return row ? { userId: row.user_id, balance: row.balance, createdAt: row.created_at, updatedAt: row.updated_at } : null;
}

export async function getLedger(db, userId, { limit = 50, before = null } = {}) {
  requireText(userId, "userId");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new DataError("invalid_input", "limit is invalid");
  if (before !== null) {
    requireTime(before.createdAt);
    requireText(before.id, "before.id");
  }
  const rows = before === null
    ? await db.prepare("SELECT * FROM ledger WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?").bind(userId, limit).all()
    : await db.prepare("SELECT * FROM ledger WHERE user_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?").bind(userId, before.createdAt, before.createdAt, before.id, limit).all();
  return rows.results.map(ledgerEntry);
}

function operationInput(input) {
  const { userId, idempotencyKey, reason, now = Date.now() } = input;
  requireText(userId, "userId");
  requireText(idempotencyKey, "idempotencyKey");
  requireText(reason, "reason", 256);
  requireTime(now);
  const actorUserId = input.actorUserId ?? userId;
  requireText(actorUserId, "actorUserId");
  return { userId, actorUserId, idempotencyKey, reason, now };
}

function matchesEntry(row, { delta, kind, reason, refundOf = null, actorUserId }) {
  return row.delta === delta && row.kind === kind && row.reason === reason && row.refund_of === refundOf && row.actor_user_id === actorUserId;
}

async function applyDelta(db, input, kind) {
  const { userId, actorUserId, idempotencyKey, reason, now } = operationInput(input);
  const amount = requireAmount(input.amount);
  const delta = kind === "debit" ? -amount : amount;
  const operationId = crypto.randomUUID();

  // In a serialized D1 batch only the newly inserted random operation id can
  // update the account. A retry's new id never matches the existing ledger row.
  // The balance condition is evaluated inside the transaction, not in JS.
  const results = await db.batch([
    db.prepare(`INSERT INTO ledger (id, user_id, actor_user_id, idempotency_key, kind, delta, balance_after, reason, created_at)
      SELECT ?, a.user_id, actor.id, ?, ?, ?, a.balance + ?, ?, ?
      FROM accounts a JOIN users u ON u.id = a.user_id JOIN users actor ON actor.id = ?
      WHERE a.user_id = ? AND u.status = 'active' AND actor.status = 'active' AND a.balance + ? BETWEEN 0 AND ?
      ON CONFLICT(user_id, idempotency_key) DO NOTHING`)
      .bind(operationId, idempotencyKey, kind, delta, delta, reason, now, actorUserId, userId, delta, MAX_CREDITS),
    db.prepare(`UPDATE accounts SET balance = balance + ?, updated_at = max(updated_at, ?)
      WHERE user_id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ? AND user_id = ?)`)
      .bind(delta, now, userId, operationId, userId),
    db.prepare("SELECT * FROM ledger WHERE user_id = ? AND idempotency_key = ?").bind(userId, idempotencyKey),
    db.prepare("SELECT a.balance, u.status FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = ?").bind(userId)
  ]);
  const row = results[2].results[0];
  if (row) {
    if (!matchesEntry(row, { delta, kind, reason, actorUserId })) throw new DataError("idempotency_conflict");
    return { ...ledgerEntry(row), replayed: row.id !== operationId };
  }
  const account = results[3].results[0];
  if (!account) throw new DataError("account_not_found");
  if (account.status !== "active") throw new DataError("account_disabled");
  throw new DataError(delta < 0 ? "insufficient_credits" : "balance_limit_exceeded");
}

// These functions are trusted server-side data operations. Route handlers must
// authorize the actor; no client may choose an arbitrary account to credit.
export function creditAccount(db, input) {
  return applyDelta(db, input, "credit");
}

export function debitAccount(db, input) {
  return applyDelta(db, input, "debit");
}

// Refunds reverse one exact debit once. The original debit determines the
// amount, so callers cannot increase the refund amount or cross account scope.
export async function refundAccount(db, input) {
  const { userId, actorUserId, idempotencyKey, reason, now } = operationInput(input);
  const debitId = requireText(input.debitId, "debitId");
  const operationId = crypto.randomUUID();
  const results = await db.batch([
    db.prepare(`INSERT INTO ledger (id, user_id, actor_user_id, idempotency_key, kind, delta, balance_after, reason, refund_of, created_at)
      SELECT ?, a.user_id, actor.id, ?, 'refund', -l.delta, a.balance - l.delta, ?, l.id, ?
      FROM accounts a JOIN users u ON u.id = a.user_id JOIN users actor ON actor.id = ? JOIN ledger l ON l.user_id = a.user_id
      WHERE a.user_id = ? AND u.status = 'active' AND actor.status = 'active' AND l.id = ? AND l.kind = 'debit'
        AND a.balance - l.delta BETWEEN 0 AND ?
        AND NOT EXISTS (SELECT 1 FROM ledger WHERE refund_of = l.id)
      ON CONFLICT(user_id, idempotency_key) DO NOTHING`)
      .bind(operationId, idempotencyKey, reason, now, actorUserId, userId, debitId, MAX_CREDITS),
    db.prepare(`UPDATE accounts
      SET balance = balance + (SELECT delta FROM ledger WHERE id = ?), updated_at = max(updated_at, ?)
      WHERE user_id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ? AND user_id = ?)`)
      .bind(operationId, now, userId, operationId, userId),
    db.prepare("SELECT * FROM ledger WHERE user_id = ? AND idempotency_key = ?").bind(userId, idempotencyKey),
    db.prepare("SELECT id, delta FROM ledger WHERE id = ? AND user_id = ? AND kind = 'debit'").bind(debitId, userId),
    db.prepare("SELECT id FROM ledger WHERE refund_of = ? AND user_id = ?").bind(debitId, userId),
    db.prepare("SELECT a.balance, u.status FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = ?").bind(userId)
  ]);
  const row = results[2].results[0];
  const debit = results[3].results[0];
  if (row) {
    if (!debit || !matchesEntry(row, { delta: -debit.delta, kind: "refund", reason, refundOf: debitId, actorUserId })) {
      throw new DataError("idempotency_conflict");
    }
    return { ...ledgerEntry(row), replayed: row.id !== operationId };
  }
  if (!debit) throw new DataError("debit_not_found");
  if (results[4].results[0]) throw new DataError("already_refunded");
  const account = results[5].results[0];
  if (!account) throw new DataError("account_not_found");
  if (account.status !== "active") throw new DataError("account_disabled");
  throw new DataError("balance_limit_exceeded");
}
