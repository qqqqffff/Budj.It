-- 008_key_rotation.sql: replacing the key that seals bank tokens, and the tokens themselves.

-- When rotate-key last replaced the token at Plaid; NULL while it is the one from linking.
ALTER TABLE connections ADD COLUMN IF NOT EXISTS token_replaced_at timestamptz;

-- As in 002: rotate-key works without a user. These reveal ids and owners only, a
-- batch at a time in id order; the values are read and written under the owner's RLS.

-- Tokens that are not sealed with the current key. A sealed value begins with its
-- version and the ID of its key, 9 bytes that are not secret (server/src/crypto.ts).
CREATE OR REPLACE FUNCTION connections_sealed_otherwise(current_header bytea, after_id uuid, batch integer)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT c.id, c.user_id FROM public.connections c
     WHERE substring(c.access_token_enc FROM 1 FOR 9) <> current_header
       AND (after_id IS NULL OR c.id > after_id)
     ORDER BY c.id LIMIT batch;
$$;

-- Tokens that Plaid issued before the given time.
CREATE OR REPLACE FUNCTION connections_with_token_before(cutoff timestamptz, after_id uuid, batch integer)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT c.id, c.user_id FROM public.connections c
     WHERE COALESCE(c.token_replaced_at, c.created_at) < cutoff
       AND (after_id IS NULL OR c.id > after_id)
     ORDER BY c.id LIMIT batch;
$$;

REVOKE ALL ON FUNCTION connections_sealed_otherwise(bytea, uuid, integer),
    connections_with_token_before(timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION connections_sealed_otherwise(bytea, uuid, integer),
    connections_with_token_before(timestamptz, uuid, integer) TO budjit_api;
