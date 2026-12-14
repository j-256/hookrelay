-- An occurrence after resolution starts a new episode for notification coverage
ALTER TABLE operational_signals ADD COLUMN episode_occurrence INTEGER NOT NULL DEFAULT 1;
ALTER TABLE operational_signals ADD COLUMN episode_started_at TEXT;

ALTER TABLE operational_alert_deliveries ADD COLUMN attempted_occurrences INTEGER NOT NULL DEFAULT 0;
ALTER TABLE operational_alert_deliveries ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE operational_alert_deliveries ADD COLUMN failure_since TEXT;
ALTER TABLE operational_alert_deliveries ADD COLUMN permanent_failure INTEGER NOT NULL DEFAULT 0;

-- One counter survives short episodes without adding a per-event history or replaying old closures
CREATE TABLE watchdog_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  scheduled_at TEXT,
  completed_at TEXT,
  unreported_recoveries INTEGER NOT NULL DEFAULT 0
);
INSERT INTO watchdog_state (singleton) VALUES (1);

CREATE TRIGGER watchdog_unreported_recovery
AFTER UPDATE OF resolved_at ON operational_signals
WHEN OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL
  AND (NEW.resolution_reason IS NULL OR NEW.resolution_reason = 'recovered')
  AND NOT EXISTS (
    SELECT 1 FROM operational_alert_deliveries a
    WHERE a.fingerprint = NEW.fingerprint AND a.alerted_occurrences >= NEW.episode_occurrence
  )
BEGIN
  UPDATE watchdog_state SET unreported_recoveries = unreported_recoveries + 1 WHERE singleton = 1;
END;
