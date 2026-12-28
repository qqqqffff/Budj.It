-- 005_security_events.sql: who signed in, linked, exported or erased, and when.
--
-- Append-only for the API's login: it may insert, never read, change or delete,
-- so taking over the app does not let anyone rewrite the record. It holds no
-- names, institutions, amounts, tokens or codes, and outlives an erasure of the
-- user's data for that reason. Rows are deleted after a year.
CREATE TABLE IF NOT EXISTS security_events (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at            timestamptz NOT NULL DEFAULT now(),
    event         text NOT NULL,
    user_id       uuid,
    connection_id uuid,
    ip            inet
);
CREATE INDEX IF NOT EXISTS security_events_at_idx ON security_events (at);
CREATE INDEX IF NOT EXISTS security_events_user_idx ON security_events (user_id, at);

REVOKE ALL ON security_events FROM budjit_api;
GRANT INSERT ON security_events TO budjit_api;

-- The API cannot delete rows itself, only ask for this fixed clean-up.
CREATE OR REPLACE FUNCTION delete_old_security_events()
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DELETE FROM public.security_events WHERE at < now() - interval '1 year';
$$;
REVOKE ALL ON FUNCTION delete_old_security_events() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_old_security_events() TO budjit_api;
