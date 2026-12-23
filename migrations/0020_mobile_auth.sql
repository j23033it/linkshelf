CREATE TABLE mobile_auth_codes (
  code_hash TEXT PRIMARY KEY,
  code_challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_mobile_auth_codes_expires ON mobile_auth_codes(expires_at);
