-- One global admission slot, shared by all sessions; no unbounded log table.
ALTER TABLE settings ADD COLUMN migration_requeued_at INTEGER;
