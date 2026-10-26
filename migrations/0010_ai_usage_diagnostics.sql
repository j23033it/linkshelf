-- Only bounded usage field paths; never store provider payloads or field values.
ALTER TABLE ai_usage ADD COLUMN unknown_usage_paths TEXT
  CHECK (unknown_usage_paths IS NULL OR (json_valid(unknown_usage_paths)
    AND json_type(unknown_usage_paths)='array' AND length(unknown_usage_paths)<=2200));
