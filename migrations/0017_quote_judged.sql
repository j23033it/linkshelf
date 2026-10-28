ALTER TABLE items ADD COLUMN quote_judged INTEGER NOT NULL DEFAULT 0;
-- Existing quote attempts and claims must remain in judgment mode after upgrade.
UPDATE items SET quote_judged=1 WHERE quote_pending=1 AND (ai_runs>0 OR ai_claim_id IS NOT NULL);
