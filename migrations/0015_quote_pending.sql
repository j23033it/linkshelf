ALTER TABLE items ADD COLUMN quote_pending INTEGER NOT NULL DEFAULT 0;
UPDATE items SET quote_pending=1 WHERE quote_target_id IS NOT NULL;
CREATE TRIGGER items_mark_quote_pending AFTER UPDATE OF quote_target_id ON items
WHEN NEW.quote_target_id IS NOT NULL AND NEW.quote_pending=0
BEGIN
  UPDATE items SET quote_pending=1 WHERE id=NEW.id;
END;
CREATE TRIGGER items_mark_quote_pending_insert AFTER INSERT ON items
WHEN NEW.quote_target_id IS NOT NULL AND NEW.quote_pending=0
BEGIN
  UPDATE items SET quote_pending=1 WHERE id=NEW.id;
END;
