const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_MEDIA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUDIO_TYPES = new Set([
  "audio/aac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm"
]);

export class MediaError extends Error {
  constructor(code) {
    super(code);
    this.name = "MediaError";
    this.code = code;
  }
}

function requireUserId(userId) {
  if (typeof userId !== "string" || userId.length < 1 || userId.length > 128 || userId.includes("\0")) {
    throw new MediaError("invalid_input");
  }
  return userId;
}

function requireTime(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new MediaError("invalid_input");
  return value;
}

function requireExpiry(expiresAt, now) {
  requireTime(expiresAt);
  if (expiresAt <= now || expiresAt - now > MAX_MEDIA_TTL_MS) throw new MediaError("invalid_expiry");
  return expiresAt;
}

function requireBucket(bucket) {
  if (!bucket || typeof bucket.put !== "function" || typeof bucket.get !== "function" || typeof bucket.delete !== "function") {
    throw new MediaError("media_unavailable");
  }
  return bucket;
}

function normalizeAudio(contentType, body) {
  if (typeof contentType !== "string") throw new MediaError("invalid_content_type");
  const normalized = contentType.split(";", 1)[0].trim().toLowerCase();
  if (!AUDIO_TYPES.has(normalized)) throw new MediaError("invalid_content_type");

  let size;
  if (body instanceof ArrayBuffer) size = body.byteLength;
  else if (ArrayBuffer.isView(body)) size = body.byteLength;
  else if (typeof Blob !== "undefined" && body instanceof Blob) size = body.size;
  else throw new MediaError("invalid_body");
  if (size < 1 || size > MAX_MEDIA_BYTES) throw new MediaError("invalid_size");
  return { contentType: normalized, size };
}

function publicMedia(row) {
  return {
    id: row.id,
    contentType: row.content_type,
    byteSize: row.byte_size,
    createdAt: row.created_at,
    expiresAt: row.expires_at
  };
}

function requireDatabase(db) {
  if (!db || typeof db.prepare !== "function") throw new MediaError("database_unavailable");
  return db;
}

/** Stores audio under a server-generated private R2 key and records its owner in D1. */
export async function storeMedia(db, bucket, { userId, body, contentType, expiresAt, now = Date.now() }) {
  requireDatabase(db);
  requireBucket(bucket);
  requireUserId(userId);
  requireTime(now);
  requireExpiry(expiresAt, now);
  const audio = normalizeAudio(contentType, body);
  const id = crypto.randomUUID();
  const objectKey = `audio/${crypto.randomUUID()}`;

  try {
    const inserted = await db.prepare(`
      INSERT INTO media_objects (id, user_id, object_key, content_type, byte_size, created_at, expires_at, deleted_at)
      SELECT ?, id, ?, ?, ?, ?, ?, NULL FROM users WHERE id = ? AND status = 'active'
    `).bind(id, objectKey, audio.contentType, audio.size, now, expiresAt, userId).run();
    if (inserted.meta?.changes === 0) throw new MediaError("user_not_found");
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError("media_unavailable");
  }

  try {
    await bucket.put(objectKey, body, {
      httpMetadata: { contentType: audio.contentType, cacheControl: "private, no-store" },
      customMetadata: { mediaId: id }
    });
  } catch {
    await db.prepare("UPDATE media_objects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
      .bind(now, id).run().catch(() => {});
    try {
      await bucket.delete(objectKey);
      await db.prepare("UPDATE media_objects SET storage_deleted_at = ? WHERE id = ? AND storage_deleted_at IS NULL")
        .bind(now, id).run();
    } catch {}
    throw new MediaError("media_unavailable");
  }

  return { ...publicMedia({ id, content_type: audio.contentType, byte_size: audio.size, created_at: now, expires_at: expiresAt }) };
}

/** Reads only active, unexpired media belonging to the authenticated user. */
export async function getMedia(db, bucket, { id, userId, now = Date.now() }) {
  requireDatabase(db);
  requireBucket(bucket);
  requireUserId(userId);
  requireTime(now);
  if (typeof id !== "string" || id.length > 128) throw new MediaError("invalid_input");

  const row = await db.prepare(`
    SELECT id, user_id, object_key, content_type, byte_size, created_at, expires_at
    FROM media_objects
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND expires_at > ?
      AND storage_deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM users WHERE users.id = media_objects.user_id AND users.status = 'active')
  `).bind(id, userId, now).first();
  if (!row) return null;
  const object = await bucket.get(row.object_key);
  if (!object) return null;
  return { media: publicMedia(row), object };
}

/** Removes the caller's private R2 object, then leaves an ownership tombstone in D1. */
export async function deleteMedia(db, bucket, { id, userId, now = Date.now() }) {
  requireDatabase(db);
  requireBucket(bucket);
  requireUserId(userId);
  requireTime(now);
  if (typeof id !== "string" || id.length > 128) throw new MediaError("invalid_input");

  const row = await db.prepare(`
    SELECT object_key FROM media_objects
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL
  `).bind(id, userId).first();
  if (!row) return false;
  const marked = await db.prepare(`
    UPDATE media_objects SET deleted_at = ?
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL
  `).bind(now, id, userId).run();
  if (marked.meta?.changes === 0) return false;
  // Keep a durable tombstone before R2 deletion so failed deletes can be retried.
  await bucket.delete(row.object_key);
  const result = await db.prepare(`
    UPDATE media_objects SET storage_deleted_at = ?
    WHERE id = ? AND user_id = ? AND storage_deleted_at IS NULL
  `).bind(now, id, userId).run();
  if (result.meta?.changes === 0) return false;
  return true;
}

/** Deletes expired objects in bounded batches while retaining D1 tombstones for audit and replay safety. */
export async function purgeExpiredMedia(db, bucket, { now = Date.now(), limit = 100 } = {}) {
  requireDatabase(db);
  requireBucket(bucket);
  requireTime(now);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new MediaError("invalid_input");

  const { results = [] } = await db.prepare(`
    SELECT id, object_key FROM media_objects
    WHERE storage_deleted_at IS NULL AND (expires_at <= ? OR deleted_at IS NOT NULL)
    ORDER BY expires_at, id LIMIT ?
  `).bind(now, limit).all();
  let deleted = 0;
  for (const row of results) {
    // Expired/deleted media stays inaccessible while R2 deletion is retried on the next sweep.
    await bucket.delete(row.object_key);
    const result = await db.prepare(`
      UPDATE media_objects SET deleted_at = coalesce(deleted_at, ?), storage_deleted_at = ?
      WHERE id = ? AND storage_deleted_at IS NULL
    `).bind(now, now, row.id).run();
    if (result.meta?.changes === 0) continue;
    deleted += 1;
  }
  return deleted;
}
