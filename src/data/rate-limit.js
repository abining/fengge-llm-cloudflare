import { normalizeEmail, requireText, requireTime } from "./common.js";

const WINDOW_MS = 60 * 60 * 1000;
const COOLDOWN_MS = 60 * 1000;

export async function claimOtpSend(db, { email, requestId, now = Date.now() }) {
  email = normalizeEmail(email);
  requireText(requestId, "requestId");
  requireTime(now);
  const result = await db.batch([
    db.prepare(`INSERT INTO otp_send_limits (email, window_started_at, send_count, next_allowed_at)
      VALUES (?, ?, 0, 0) ON CONFLICT(email) DO NOTHING`).bind(email, now),
    db.prepare(`UPDATE otp_send_limits SET
        window_started_at = CASE WHEN window_started_at <= ? THEN ? ELSE window_started_at END,
        send_count = CASE WHEN window_started_at <= ? THEN 1 ELSE send_count + 1 END,
        next_allowed_at = ?, last_request_id = ?
      WHERE email = ? AND next_allowed_at <= ?
        AND (window_started_at <= ? OR send_count < 5)`)
      .bind(now - WINDOW_MS, now, now - WINDOW_MS, now + COOLDOWN_MS, requestId, email, now, now - WINDOW_MS),
    db.prepare("SELECT last_request_id FROM otp_send_limits WHERE email = ?").bind(email)
  ]);
  return result[2].results[0]?.last_request_id === requestId;
}

export async function claimAiRequest(db, { userId, requestId, now = Date.now() }) {
  requireText(userId, "userId");
  requireText(requestId, "requestId");
  requireTime(now);
  const result = await db.batch([
    db.prepare(`INSERT INTO ai_request_limits (user_id, window_started_at, request_count)
      VALUES (?, ?, 0) ON CONFLICT(user_id) DO NOTHING`).bind(userId, now),
    db.prepare(`UPDATE ai_request_limits SET
        window_started_at = CASE WHEN window_started_at <= ? THEN ? ELSE window_started_at END,
        request_count = CASE WHEN window_started_at <= ? THEN 1 ELSE request_count + 1 END,
        last_request_id = ?
      WHERE user_id = ? AND (window_started_at <= ? OR request_count < 30)
        AND EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')`)
      .bind(now - WINDOW_MS, now, now - WINDOW_MS, requestId, userId, now - WINDOW_MS, userId),
    db.prepare("SELECT last_request_id FROM ai_request_limits WHERE user_id = ?").bind(userId)
  ]);
  return result[2].results[0]?.last_request_id === requestId;
}
