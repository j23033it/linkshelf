-- Consolidate AI settings to Gemini Helium (paid tier, native generateContent API)
-- with a simple low/medium thinking-level switch.
ALTER TABLE settings ADD COLUMN ai_thinking_level TEXT NOT NULL DEFAULT 'low' CHECK (ai_thinking_level IN ('low','medium'));

-- Preserve an existing Google API key; clear keys belonging to removed providers (fail-closed).
UPDATE settings SET
  ai_api_key_encrypted = CASE WHEN ai_provider='google' THEN ai_api_key_encrypted ELSE NULL END,
  ai_api_key_last4 = CASE WHEN ai_provider='google' THEN ai_api_key_last4 ELSE NULL END,
  ai_provider = 'google',
  ai_model = 'gemini-helium',
  ai_thinking_level = 'low',
  ai_fallback_provider = NULL,
  ai_fallback_model = NULL,
  ai_fallback_api_key_encrypted = NULL,
  ai_fallback_api_key_last4 = NULL,
  ai_primary_cooldown_until = 0
WHERE id = 1;
