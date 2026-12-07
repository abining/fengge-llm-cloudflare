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

async function applyDelta(db, input, kind, aiRequestType = null) {
  const { userId, actorUserId, idempotencyKey, reason, now } = operationInput(input);
  const amount = requireAmount(input.amount);
  const delta = kind === "debit" ? -amount : amount;
  const operationId = crypto.randomUUID();

  // In a serialized D1 batch only the newly inserted random operation id can
  // update the account. A retry's new id never matches the existing ledger row.
  // The balance condition is evaluated inside the transaction, not in JS.
  const statements = [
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
  ];
  if (aiRequestType) {
    statements.splice(2, 0, db.prepare(`INSERT INTO ai_debit_requests
      (user_id, idempotency_key, debit_id, request_type, status, created_at, updated_at, stale_after)
      SELECT ?, ?, ?, ?, 'pending', ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM ledger WHERE id = ? AND user_id = ? AND kind = 'debit'
      ) ON CONFLICT(user_id, idempotency_key) DO NOTHING`)
      .bind(userId, idempotencyKey, operationId, aiRequestType, now, now, input.staleAfter, operationId, userId));
    statements.splice(4, 0, db.prepare("SELECT * FROM ai_debit_requests WHERE user_id = ? AND idempotency_key = ?").bind(userId, idempotencyKey));
  }
  const results = await db.batch(statements);
  const row = results[aiRequestType ? 3 : 2].results[0];
  if (row) {
    if (!matchesEntry(row, { delta, kind, reason, actorUserId })) throw new DataError("idempotency_conflict");
    const result = { ...ledgerEntry(row), replayed: row.id !== operationId };
    if (aiRequestType) {
      const state = results[4].results[0];
      if (!state || state.debit_id !== row.id || state.request_type !== aiRequestType) throw new DataError("idempotency_conflict");
      result.request = aiRequestEntry(state);
    }
    return result;
  }
  const account = results[aiRequestType ? 5 : 3].results[0];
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

function aiRequestEntry(row) {
  return { userId: row.user_id, idempotencyKey: row.idempotency_key, debitId: row.debit_id, type: row.request_type, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at, staleAfter: row.stale_after, refundId: row.refund_id, resultMediaId: row.result_media_id };
}

export async function getAiDebitRequest(db, { userId, idempotencyKey }) {
  requireText(userId, "userId");
  requireText(idempotencyKey, "idempotencyKey");
  const row = await db.prepare(`SELECT r.*, l.delta FROM ai_debit_requests r
    JOIN ledger l ON l.id = r.debit_id
    WHERE r.user_id = ? AND r.idempotency_key = ?`).bind(userId, idempotencyKey).first();
  return row ? { request: aiRequestEntry(row), amount: -row.delta } : null;
}

export async function reserveAiDebit(db, input) {
  if (!input || !["chat", "tts"].includes(input.requestType)) throw new DataError("invalid_input", "requestType is invalid");
  const staleAfter = input.staleAfter ?? 15 * 60_000;
  if (!Number.isSafeInteger(staleAfter) || staleAfter < 60_000 || staleAfter > 60 * 60_000) throw new DataError("invalid_input", "staleAfter is invalid");
  const now = input.now ?? Date.now();
  requireTime(now);
  const result = await applyDelta(db, { ...input, now, staleAfter: now + staleAfter }, "debit", input.requestType);
  return result;
}

export async function completeAiDebit(db, { userId, idempotencyKey, now = Date.now(), resultMediaId = null }) {
  requireText(userId, "userId");
  requireText(idempotencyKey, "idempotencyKey");
  requireTime(now);
  if (resultMediaId !== null) requireText(resultMediaId, "resultMediaId");
  const result = await db.prepare(`UPDATE ai_debit_requests SET status = 'completed', result_media_id = ?, updated_at = max(updated_at, ?)
    WHERE user_id = ? AND idempotency_key = ? AND status = 'pending' AND stale_after > ?`).bind(resultMediaId, now, userId, idempotencyKey, now).run();
  const row = await db.prepare("SELECT * FROM ai_debit_requests WHERE user_id = ? AND idempotency_key = ?").bind(userId, idempotencyKey).first();
  if (!row) throw new DataError("ai_request_not_found");
  return { ...aiRequestEntry(row), completed: result.meta.changes === 1 };
}

export async function reconcileStaleAiDebits(db, { now = Date.now(), limit = 50 } = {}) {
  requireTime(now);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new DataError("invalid_input", "limit is invalid");
  const candidates = await db.prepare(`SELECT user_id, idempotency_key, debit_id FROM ai_debit_requests
    WHERE status = 'pending' AND stale_after <= ? ORDER BY stale_after, debit_id LIMIT ?`).bind(now, limit).all();
  let refunded = 0;
  for (const candidate of candidates.results) {
    const refundId = crypto.randomUUID();
    const result = await db.batch([
      db.prepare(`INSERT INTO ledger (id, user_id, actor_user_id, idempotency_key, kind, delta, balance_after, reason, refund_of, created_at)
        SELECT ?, a.user_id, l.actor_user_id, 'ai-stale-refund:' || l.id, 'refund', -l.delta, a.balance - l.delta,
          'stale AI request recovery', l.id, ? FROM accounts a JOIN ledger l ON l.user_id = a.user_id
        JOIN ai_debit_requests r ON r.debit_id = l.id
        WHERE r.user_id = ? AND r.idempotency_key = ? AND r.debit_id = ? AND r.status = 'pending'
          AND r.stale_after <= ? AND l.kind = 'debit' AND a.balance - l.delta BETWEEN 0 AND ?
          AND NOT EXISTS (SELECT 1 FROM ledger WHERE refund_of = l.id)
        ON CONFLICT(user_id, idempotency_key) DO NOTHING`)
        .bind(refundId, now, candidate.user_id, candidate.idempotency_key, candidate.debit_id, now, MAX_CREDITS),
      db.prepare(`UPDATE accounts SET balance = balance + (SELECT delta FROM ledger WHERE id = ?), updated_at = max(updated_at, ?)
        WHERE user_id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ? AND user_id = ?)`)
        .bind(refundId, now, candidate.user_id, refundId, candidate.user_id),
      db.prepare(`UPDATE ai_debit_requests SET status = 'refunded', refund_id = ?, updated_at = max(updated_at, ?)
        WHERE user_id = ? AND idempotency_key = ? AND debit_id = ? AND status = 'pending'
          AND EXISTS (SELECT 1 FROM ledger WHERE id = ? AND kind = 'refund' AND refund_of = ?)`).bind(refundId, now, candidate.user_id, candidate.idempotency_key, candidate.debit_id, refundId, candidate.debit_id)
    ]);
    refunded += result[2].meta.changes;
  }
  return { scanned: candidates.results.length, refunded };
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
    db.prepare("SELECT a.balance, u.status FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = ?").bind(userId),
    db.prepare(`UPDATE ai_debit_requests SET status = 'refunded', refund_id = (
        SELECT id FROM ledger WHERE refund_of = ? AND user_id = ? AND kind = 'refund'
      ), updated_at = max(updated_at, ?)
      WHERE user_id = ? AND debit_id = ? AND status = 'pending'
        AND EXISTS (SELECT 1 FROM ledger WHERE refund_of = ? AND user_id = ? AND kind = 'refund')`)
      .bind(debitId, userId, now, userId, debitId, debitId, userId)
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
