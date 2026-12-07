ALTER TABLE ledger ADD COLUMN actor_user_id TEXT REFERENCES users(id);

UPDATE ledger SET actor_user_id = user_id WHERE actor_user_id IS NULL;

CREATE TRIGGER ledger_actor_required
BEFORE INSERT ON ledger
WHEN NEW.actor_user_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'ledger actor is required');
END;
