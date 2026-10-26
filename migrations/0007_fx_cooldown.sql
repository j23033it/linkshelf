ALTER TABLE settings ADD COLUMN fx_cooldown_until INTEGER NOT NULL DEFAULT 0 CHECK(fx_cooldown_until>=0);
