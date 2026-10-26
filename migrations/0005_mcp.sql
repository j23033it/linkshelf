-- One bounded counter per live token; rotation retains the budget, deletion
-- removes it. Token issuance rotates the primary key through an UPSERT.
CREATE TABLE mcp_rate_limits (
  token_id TEXT PRIMARY KEY REFERENCES api_tokens(id) ON DELETE CASCADE ON UPDATE CASCADE,
  window_start INTEGER NOT NULL,
  calls INTEGER NOT NULL CHECK(calls BETWEEN 1 AND 60)
);
