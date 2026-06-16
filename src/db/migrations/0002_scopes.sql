-- Per-credential capability scopes (optional restriction; NULL = unrestricted).
-- A scope narrows which connections + capability groups (and read/write mode) a
-- bearer credential may use. It is JSON; see src/auth/scope.ts (TokenScope).
--
-- Carried for OAuth: consent stores the chosen scope, it is threaded onto the
-- authorization code, then copied to the grant at token exchange. The grant
-- column survives refresh (refresh UPDATEs only the token hashes).

ALTER TABLE api_tokens ADD COLUMN scope TEXT;
ALTER TABLE oauth_consents ADD COLUMN scope TEXT;
ALTER TABLE oauth_authorization_codes ADD COLUMN scope TEXT;
ALTER TABLE oauth_grants ADD COLUMN scope TEXT;
