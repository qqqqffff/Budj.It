-- 003_handoff_sessions.sql: sessions made from an Apollo SFS sign-in handoff.
--
-- Those carry an identity, not a Keycloak refresh token, so the column becomes
-- optional. Such a session simply ends at expires_at; the next visit goes
-- through Apollo's login page again (silently while Apollo's session lives).
ALTER TABLE sessions ALTER COLUMN refresh_token_enc DROP NOT NULL;
