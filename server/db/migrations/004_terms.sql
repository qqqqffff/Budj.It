-- 004_terms.sql: who agreed to which version of the bank data terms, and when.
--
-- content_sha256 fingerprints the exact text shown (server/src/terms.ts), so a
-- row still proves what was agreed to after the text changes. The API's login
-- can add and erase rows (erasing is part of deleting a user's data) but never
-- alter one.
CREATE TABLE IF NOT EXISTS terms_acceptances (
    user_id        uuid NOT NULL,
    version        text NOT NULL,
    content_sha256 text NOT NULL,
    accepted_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, version)
);

ALTER TABLE terms_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE terms_acceptances FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS terms_acceptances_owned_by_current_user ON terms_acceptances;
CREATE POLICY terms_acceptances_owned_by_current_user ON terms_acceptances
    USING      (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
    WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

GRANT SELECT, INSERT, DELETE ON terms_acceptances TO budjit_api;
