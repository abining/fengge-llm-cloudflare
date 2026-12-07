import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { deleteMedia, getMedia, MediaError, purgeExpiredMedia, storeMedia } from "./index.js";

const NOW = 1_800_000_000_000;
let mf;
let db;
let bucket;
let userId;
let otherUserId;

before(async () => {
  const options = convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('media test harness'); } }",
    compatibilityDate: "2026-12-07",
    d1Databases: { DB: "isolated-media-tests" },
    r2Buckets: ["MEDIA"]
  });
  mf = new Miniflare({ ...options, telemetry: { enabled: false } });
  db = await mf.getD1Database("DB");
  bucket = await mf.getR2Bucket("MEDIA");
  const migrationDirectory = new URL("../../migrations/", import.meta.url);
  const migrations = (await readdir(migrationDirectory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrations) {
    const migration = await readFile(new URL(file, migrationDirectory), "utf8");
    const statements = file === "0001_initial.sql"
      ? migration.split(";").map((sql) => sql.trim()).filter(Boolean)
      : migration.split(/\n\s*\n/).map((sql) => sql.trim()).filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();
  }
  userId = crypto.randomUUID();
  otherUserId = crypto.randomUUID();
  for (const id of [userId, otherUserId]) {
    await db.prepare(`INSERT INTO users (id, email, status, role, created_at, updated_at) VALUES (?, ?, 'active', 'user', ?, ?)`)
      .bind(id, `${id}@example.test`, NOW - 1, NOW - 1).run();
  }
});

after(async () => {
  if (mf) await mf.dispose();
});

test("stores audio with an opaque server-generated key and returns no R2 path", async () => {
  const stored = await storeMedia(db, bucket, {
    userId, body: new Uint8Array([1, 2, 3, 4]), contentType: "audio/mpeg; charset=binary",
    expiresAt: NOW + 60_000, now: NOW
  });
  assert.equal(stored.contentType, "audio/mpeg");
  assert.equal(stored.byteSize, 4);
  assert.equal("objectKey" in stored, false);
  assert.equal("userId" in stored, false);
  const row = await db.prepare("SELECT object_key FROM media_objects WHERE id = ?").bind(stored.id).first();
  assert.match(row.object_key, /^audio\/[0-9a-f-]{36}$/);
  const object = await bucket.get(row.object_key);
  assert.equal(object.httpMetadata.contentType, "audio/mpeg");
  assert.equal(object.httpMetadata.cacheControl, "private, no-store");
});

test("reads require ownership, active account, and unexpired media", async () => {
  const stored = await storeMedia(db, bucket, {
    userId, body: new Uint8Array([9, 8, 7]), contentType: "audio/wav", expiresAt: NOW + 60_000, now: NOW
  });
  assert.equal(await getMedia(db, bucket, { id: stored.id, userId: otherUserId, now: NOW }), null);
  const result = await getMedia(db, bucket, { id: stored.id, userId, now: NOW });
  assert.equal(result.media.id, stored.id);
  assert.deepEqual([...new Uint8Array(await result.object.arrayBuffer())], [9, 8, 7]);
  assert.equal(await getMedia(db, bucket, { id: stored.id, userId, now: NOW + 60_000 }), null);
});

test("owner deletion prevents future reads and removes the R2 object", async () => {
  const stored = await storeMedia(db, bucket, {
    userId, body: new Uint8Array([1]), contentType: "audio/ogg", expiresAt: NOW + 60_000, now: NOW
  });
  assert.equal(await deleteMedia(db, bucket, { id: stored.id, userId: otherUserId, now: NOW + 1 }), false);
  assert.equal(await deleteMedia(db, bucket, { id: stored.id, userId, now: NOW + 1 }), true);
  assert.equal(await deleteMedia(db, bucket, { id: stored.id, userId, now: NOW + 2 }), false);
  assert.equal(await getMedia(db, bucket, { id: stored.id, userId, now: NOW + 2 }), null);
  const row = await db.prepare("SELECT deleted_at FROM media_objects WHERE id = ?").bind(stored.id).first();
  assert.equal(row.deleted_at, NOW + 1);
});

test("purges expired rows in bounded batches while retaining tombstones", async () => {
  const expired = await storeMedia(db, bucket, {
    userId, body: new Uint8Array([1]), contentType: "audio/mp4", expiresAt: NOW + 10, now: NOW
  });
  const live = await storeMedia(db, bucket, {
    userId, body: new Uint8Array([2]), contentType: "audio/mp4", expiresAt: NOW + 100, now: NOW
  });
  assert.equal(await purgeExpiredMedia(db, bucket, { now: NOW + 10, limit: 1 }), 1);
  assert.equal(await getMedia(db, bucket, { id: expired.id, userId, now: NOW + 10 }), null);
  assert.ok(await getMedia(db, bucket, { id: live.id, userId, now: NOW + 10 }));
  assert.equal((await db.prepare("SELECT deleted_at FROM media_objects WHERE id = ?").bind(expired.id).first()).deleted_at, NOW + 10);
});

test("tracks a partially written R2 object when compensating deletion fails", async () => {
  let failDelete = true;
  let objectKey;
  const partialBucket = {
    put: async (key, body, options) => {
      objectKey = key;
      await bucket.put(key, body, options);
      throw new Error("ambiguous R2 write failure");
    },
    get: (key) => bucket.get(key),
    delete: async (key) => {
      if (failDelete) {
        failDelete = false;
        throw new Error("temporary R2 delete failure");
      }
      return bucket.delete(key);
    }
  };
  await assert.rejects(storeMedia(db, partialBucket, {
    userId, body: new Uint8Array([1, 2]), contentType: "audio/mpeg", expiresAt: NOW + 60_000, now: NOW
  }), (error) => error instanceof MediaError && error.code === "media_unavailable");
  assert.ok(await bucket.get(objectKey));
  const row = await db.prepare("SELECT id, deleted_at, storage_deleted_at FROM media_objects WHERE object_key = ?").bind(objectKey).first();
  assert.ok(Number.isSafeInteger(row.deleted_at));
  assert.equal(row.storage_deleted_at, null);
  assert.equal(await purgeExpiredMedia(db, bucket, { now: NOW + 1 }), 1);
  assert.equal(await bucket.get(objectKey), null);
  const cleaned = await db.prepare("SELECT storage_deleted_at FROM media_objects WHERE id = ?").bind(row.id).first();
  assert.ok(Number.isSafeInteger(cleaned.storage_deleted_at));
});

test("rejects unsupported types, oversized payloads, invalid expiry, and unknown owners", async () => {
  await assert.rejects(storeMedia(db, bucket, {
    userId, body: new Uint8Array([1]), contentType: "image/png", expiresAt: NOW + 10, now: NOW
  }), (error) => error instanceof MediaError && error.code === "invalid_content_type");
  await assert.rejects(storeMedia(db, bucket, {
    userId, body: new Uint8Array(25 * 1024 * 1024 + 1), contentType: "audio/wav", expiresAt: NOW + 10, now: NOW
  }), (error) => error instanceof MediaError && error.code === "invalid_size");
  await assert.rejects(storeMedia(db, bucket, {
    userId, body: new Uint8Array([1]), contentType: "audio/wav", expiresAt: NOW, now: NOW
  }), (error) => error instanceof MediaError && error.code === "invalid_expiry");
  await assert.rejects(storeMedia(db, bucket, {
    userId: crypto.randomUUID(), body: new Uint8Array([1]), contentType: "audio/wav", expiresAt: NOW + 10, now: NOW
  }), (error) => error instanceof MediaError && error.code === "user_not_found");
});
