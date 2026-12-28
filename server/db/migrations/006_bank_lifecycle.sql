-- 006_bank_lifecycle.sql: when bank data is fetched, and when it is erased.
--
-- Fetches are asked for, never scheduled: a visit, linking, reconnecting or a
-- refresh sets connections.fetch_at and the worker picks it up. The daily
-- schedule of 002 (next_refresh_at) is no longer read, so what it still holds
-- cannot start a fetch. The column stays only because 002 is re-applied first
-- on every deploy and needs it.

-- ── Visits ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS visits (
    user_id       uuid PRIMARY KEY,
    -- When this table first learned of the user. Counts as the last visit until
    -- there is one, so people from before this table start with a full year.
    known_since   timestamptz NOT NULL DEFAULT now(),
    last_visit_at timestamptz,
    -- Since when Keycloak has said that the account does not exist.
    missing_since timestamptz,
    -- The Keycloak service account that last found this user. A rebuilt Keycloak
    -- gives it a new ID, and then knows nothing about the people from before.
    seen_by       uuid
);
ALTER TABLE visits ENABLE ROW LEVEL SECURITY;
ALTER TABLE visits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS visits_owned_by_current_user ON visits;
CREATE POLICY visits_owned_by_current_user ON visits
    USING      (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
    WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON visits TO budjit_api;

-- ── Connections ──────────────────────────────────────────────────────────────
ALTER TABLE connections
    DROP COLUMN IF EXISTS sync_cursor,
    -- The worker fetches once this passes; NULL means nothing was asked for.
    ADD COLUMN IF NOT EXISTS fetch_at timestamptz,
    -- The last fetch of the whole connection, successful or not.
    ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz,
    ADD COLUMN IF NOT EXISTS manual_refreshed_at timestamptz,
    -- How often to look again while Plaid is still collecting past transactions.
    ADD COLUMN IF NOT EXISTS history_checks_left smallint NOT NULL DEFAULT 0,
    -- When the user withdrew their permission at the bank or Plaid.
    ADD COLUMN IF NOT EXISTS revoked_at timestamptz,
    -- Plaid IDs of accounts withdrawn at the bank: never stored again until the
    -- user reconnects, even if Plaid still lists them.
    ADD COLUMN IF NOT EXISTS revoked_account_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_status_check;
ALTER TABLE connections ADD CONSTRAINT connections_status_check
    CHECK (status IN ('ok', 'login_required', 'pending_disconnect', 'error', 'revoked'));
-- Withdrawals were recorded as an ordinary "sign in again" until now, and their data kept for good.
UPDATE connections SET status = 'revoked', error_code = 'USER_PERMISSION_REVOKED', revoked_at = now()
 WHERE status = 'login_required' AND error_code IN ('USER_PERMISSION_REVOKED', 'ITEM_NOT_FOUND');
CREATE INDEX IF NOT EXISTS connections_fetch_idx ON connections (fetch_at) WHERE fetch_at IS NOT NULL;

-- ── Transactions held per account ────────────────────────────────────────────
-- transactions_from: every transaction from this day on is stored; NULL until
-- the first load is complete. transactions_through: how far Plaid's own data
-- reached at the last fetch.
--
-- Derived once, when the columns are added. Later runs must not guess for an
-- account whose first load is still incomplete.
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'accounts' AND column_name = 'transactions_from') THEN
        ALTER TABLE accounts ADD COLUMN transactions_from date, ADD COLUMN transactions_through date;
        UPDATE accounts a
           SET transactions_from = GREATEST(t.first, (now() AT TIME ZONE 'UTC')::date - 365),
               transactions_through = (c.refreshed_at AT TIME ZONE 'UTC')::date
          FROM connections c, (SELECT account_id, min(date) AS first FROM transactions GROUP BY account_id) t
         WHERE c.id = a.connection_id AND t.account_id = a.id AND c.refreshed_at IS NOT NULL
           AND a.type IN ('depository', 'credit', 'loan');
    END IF;
END
$$;

-- ── Cross-user operations ────────────────────────────────────────────────────
-- As in 002: background work starts without a user, and these reveal ids only,
-- or do one fixed thing.

-- Replaces 002's claim_due_connection. A new name, because 002 recreates the
-- old one for a moment on every deploy, and it would fetch without a visit.
DROP FUNCTION IF EXISTS claim_due_connection(interval);

-- Claims one connection with a fetch waiting. Taking it off the queue here means
-- that a fetch which fails or dies is not repeated until someone asks again.
CREATE OR REPLACE FUNCTION claim_queued_connection(lease interval)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    UPDATE public.connections c SET lease_until = now() + lease, last_attempt_at = now(), fetch_at = NULL
     WHERE c.id = (
        SELECT d.id FROM public.connections d
         WHERE d.fetch_at <= now()
           AND d.status NOT IN ('login_required', 'revoked')
           AND (d.lease_until IS NULL OR d.lease_until < now())
         ORDER BY d.fetch_at
         LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING c.id, c.user_id;
$$;

-- Starts the clock for users who have data or a session but have not sent a visit.
CREATE OR REPLACE FUNCTION register_users()
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    INSERT INTO public.visits (user_id)
    SELECT user_id FROM public.connections UNION SELECT user_id FROM public.budgets
     UNION SELECT user_id FROM public.goals UNION SELECT user_id FROM public.terms_acceptances
     UNION SELECT user_id FROM public.sessions
    ON CONFLICT DO NOTHING;
$$;

CREATE OR REPLACE FUNCTION known_users()
RETURNS TABLE (user_id uuid, missing_since timestamptz, seen_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT v.user_id, v.missing_since, v.seen_by FROM public.visits v;
$$;

-- No visit for a year. Someone signed in right now is not gone, whatever the clock says.
CREATE OR REPLACE FUNCTION inactive_users()
RETURNS TABLE (user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT v.user_id FROM public.visits v
     WHERE COALESCE(v.last_visit_at, v.known_since) < now() - interval '365 days'
       AND NOT EXISTS (SELECT FROM public.sessions s WHERE s.user_id = v.user_id AND s.expires_at > now());
$$;

-- Permission withdrawn 30 days ago without an answer from the user.
CREATE OR REPLACE FUNCTION expired_revocations()
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT c.id, c.user_id FROM public.connections c
     WHERE c.status = 'revoked' AND c.revoked_at < now() - interval '30 days';
$$;

-- Everything dated more than a year ago. Goals and their contributions stay,
-- because a goal's progress is the sum of them.
CREATE OR REPLACE FUNCTION delete_expired_records()
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DELETE FROM public.transactions WHERE date < (now() AT TIME ZONE 'UTC')::date - 365;
    UPDATE public.accounts SET transactions_from = (now() AT TIME ZONE 'UTC')::date - 365
     WHERE transactions_from < (now() AT TIME ZONE 'UTC')::date - 365;
    DELETE FROM public.balance_snapshots WHERE day < (now() AT TIME ZONE 'UTC')::date - 365;
    DELETE FROM public.recurring_streams WHERE last_date < (now() AT TIME ZONE 'UTC')::date - 365;
    DELETE FROM public.liabilities WHERE updated_at < now() - interval '365 days';
    DELETE FROM public.holdings h USING public.accounts a
     WHERE a.id = h.account_id AND a.refreshed_at < now() - interval '365 days';
    -- An account that is no longer shared goes entirely; one the bank has not
    -- answered for in a year only loses its old balance.
    DELETE FROM public.accounts WHERE closed AND refreshed_at < now() - interval '365 days';
    UPDATE public.accounts SET current_cents = NULL, available_cents = NULL, limit_cents = NULL
     WHERE refreshed_at < now() - interval '365 days' AND num_nonnulls(current_cents, available_cents, limit_cents) > 0;
    DELETE FROM public.budgets
     WHERE make_date(year, month, 1) + interval '1 month' <= (now() AT TIME ZONE 'UTC')::date - 365;
$$;

REVOKE ALL ON FUNCTION claim_queued_connection(interval), register_users(), known_users(), inactive_users(),
    expired_revocations(), delete_expired_records() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_queued_connection(interval), register_users(), known_users(), inactive_users(),
    expired_revocations(), delete_expired_records() TO budjit_api;
