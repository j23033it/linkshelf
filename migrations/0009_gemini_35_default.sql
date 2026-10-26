-- 0008 is applied in production with the old default; move an untouched primary to Gemini 3.5 Flash-Lite.
UPDATE settings SET ai_model='gemini-3.5-flash-lite'
  WHERE ai_provider='google' AND ai_model='gemini-2.5-flash-lite' AND ai_api_key_encrypted IS NULL;
