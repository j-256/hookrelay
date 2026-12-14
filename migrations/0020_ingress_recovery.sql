-- Legacy events have neither timestamp, including intentional no-sink subscriptions
ALTER TABLE events ADD COLUMN ingress_due_at TEXT;
ALTER TABLE events ADD COLUMN ingress_completed_at TEXT;
ALTER TABLE events ADD COLUMN ingress_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX events_ingress_due ON events(ingress_due_at, id)
  WHERE ingress_due_at IS NOT NULL;
CREATE INDEX events_ingress_legacy ON events(received_at, id)
  WHERE ingress_due_at IS NULL AND ingress_completed_at IS NULL;

CREATE TABLE ingress_payloads (
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK (part BETWEEN 0 AND 23),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 524288),
  PRIMARY KEY (event_id, part)
) WITHOUT ROWID;

-- Roll back the entire intake transaction before an outage can fill the database
CREATE TABLE ingress_capacity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  bytes INTEGER NOT NULL CONSTRAINT ingress_capacity_limit CHECK (bytes BETWEEN 0 AND 134217728)
);
INSERT INTO ingress_capacity (singleton, bytes) VALUES (1, 0);

CREATE TRIGGER ingress_reserve AFTER INSERT ON ingress_payloads
BEGIN
  UPDATE ingress_capacity SET bytes = bytes + length(NEW.ciphertext) WHERE singleton = 1;
END;

CREATE TRIGGER ingress_release AFTER DELETE ON ingress_payloads
BEGIN
  UPDATE ingress_capacity SET bytes = bytes - length(OLD.ciphertext) WHERE singleton = 1;
END;

CREATE INDEX operational_ingress_event ON operational_signals(event_id)
  WHERE code = 'ingress-persistence-rejected';
