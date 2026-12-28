-- 007_session_idle.sql: when a session was last used, and Apollo's report on the
-- second factor behind it.
--
-- Sessions from before this start their 15 idle minutes at the first run; later
-- runs change nothing.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now();

-- As sent in the handoff reply (budjit_mfa_requirement.md). All NULL when nothing
-- usable was reported, which never counts as a second factor.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mfa_enrolled boolean;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mfa_method text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mfa_verified_at timestamptz;

-- Handed-off sessions used to last 12 hours. Hold the ones still open to the
-- 60 minutes that new ones get.
UPDATE sessions
   SET expires_at = created_at + interval '60 minutes',
       access_expires_at = LEAST(access_expires_at, created_at + interval '60 minutes')
 WHERE refresh_token_enc IS NULL AND expires_at > created_at + interval '60 minutes';
