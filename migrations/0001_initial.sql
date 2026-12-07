PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(trim(email)))
);

CREATE TABLE auth_challenges (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'login')),
  code_digest TEXT NOT NULL CHECK (length(code_digest) = 64),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= max_attempts),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  consumed_at INTEGER,
  invalidated_at INTEGER,
  redemption_id TEXT UNIQUE,
  CHECK (consumed_at IS NULL OR consumed_at >= created_at),
  CHECK (invalidated_at IS NULL OR invalidated_at >= created_at),
  CHECK ((consumed_at IS NULL AND redemption_id IS NULL) OR (consumed_at IS NOT NULL AND redemption_id IS NOT NULL))
);
CREATE INDEX auth_challenges_email_purpose ON auth_challenges(email, purpose, created_at);

CREATE TABLE otp_send_limits (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  window_started_at INTEGER NOT NULL CHECK (window_started_at >= 0),
  send_count INTEGER NOT NULL CHECK (send_count BETWEEN 0 AND 5),
  next_allowed_at INTEGER NOT NULL CHECK (next_allowed_at >= 0),
  last_request_id TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX sessions_user_id ON sessions(user_id);

CREATE TABLE accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  balance INTEGER NOT NULL DEFAULT 0 CHECK (typeof(balance) = 'integer' AND balance BETWEEN 0 AND 1000000000000),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
);

CREATE TABLE ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES accounts(user_id),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (kind IN ('credit', 'debit', 'refund')),
  delta INTEGER NOT NULL CHECK (typeof(delta) = 'integer' AND delta != 0 AND delta BETWEEN -1000000000000 AND 1000000000000),
  balance_after INTEGER NOT NULL CHECK (typeof(balance_after) = 'integer' AND balance_after BETWEEN 0 AND 1000000000000),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 256),
  refund_of TEXT REFERENCES ledger(id),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (user_id, idempotency_key),
  UNIQUE (refund_of),
  CHECK ((kind = 'debit' AND delta < 0 AND refund_of IS NULL) OR (kind = 'credit' AND delta > 0 AND refund_of IS NULL) OR (kind = 'refund' AND delta > 0 AND refund_of IS NOT NULL))
);
CREATE INDEX ledger_user_created ON ledger(user_id, created_at, id);
