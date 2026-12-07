CREATE TABLE ai_debit_requests (
  user_id TEXT NOT NULL REFERENCES users(id),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  debit_id TEXT NOT NULL UNIQUE REFERENCES ledger(id),
  request_type TEXT NOT NULL CHECK (request_type IN ('chat', 'tts')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'refunded')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  stale_after INTEGER NOT NULL CHECK (stale_after > created_at),
  refund_id TEXT UNIQUE REFERENCES ledger(id),
  result_media_id TEXT UNIQUE REFERENCES media_objects(id),
  PRIMARY KEY (user_id, idempotency_key),
  CHECK ((status = 'refunded' AND refund_id IS NOT NULL) OR (status != 'refunded' AND refund_id IS NULL))
);

CREATE INDEX ai_debit_requests_stale ON ai_debit_requests(stale_after, debit_id) WHERE status = 'pending';
