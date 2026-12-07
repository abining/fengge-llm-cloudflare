CREATE TABLE media_objects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  object_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK (content_type IN ('audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm')),
  byte_size INTEGER NOT NULL CHECK (typeof(byte_size) = 'integer' AND byte_size BETWEEN 1 AND 26214400),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= created_at),
  storage_deleted_at INTEGER CHECK (storage_deleted_at IS NULL OR storage_deleted_at >= created_at)
);

CREATE INDEX media_objects_user_expiry ON media_objects(user_id, expires_at, deleted_at);
CREATE INDEX media_objects_expired_cleanup ON media_objects(expires_at, id) WHERE storage_deleted_at IS NULL;

CREATE TABLE ai_request_limits (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  window_started_at INTEGER NOT NULL CHECK (window_started_at >= 0),
  request_count INTEGER NOT NULL CHECK (request_count BETWEEN 0 AND 30),
  last_request_id TEXT
);
