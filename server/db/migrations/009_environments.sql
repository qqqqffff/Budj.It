-- 009_environments.sql: Plaid's sandbox and production kept apart, and testing accounts.
--
-- Every row of account data belongs to one environment and is visible only while
-- app.environment names it. '*' sees both: for erasing, exporting and key rotation.
-- Not set means nothing is visible, and nothing can be stored.
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['budgets', 'goals', 'goal_contributions', 'connections', 'accounts', 'balance_snapshots',
                             'transactions', 'liabilities', 'holdings', 'recurring_streams'] LOOP
        -- Everything from before this was made with Plaid's test banks: real ones
        -- had to wait for disk encryption (security_review.md).
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT ''sandbox''
                            CHECK (environment IN (''sandbox'', ''production''))', t);
        EXECUTE format('ALTER TABLE %I ALTER COLUMN environment SET DEFAULT current_setting(''app.environment'', true)', t);
        -- Restrictive: it narrows the owner policies, which 001 and 002 make anew on every deploy.
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_in_environment', t);
        EXECUTE format('CREATE POLICY %I ON %I AS RESTRICTIVE
                            USING      (current_setting(''app.environment'', true) IN (environment, ''*''))
                            WITH CHECK (current_setting(''app.environment'', true) IN (environment, ''*''))',
                       t || '_in_environment', t);
    END LOOP;
END
$$;

-- One budget per category and month, in each environment.
ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_user_id_year_month_category_key;
CREATE UNIQUE INDEX IF NOT EXISTS budgets_once_per_environment_idx ON budgets (user_id, environment, year, month, category);

ALTER TABLE sessions
    -- What an admin switched this session to; NULL is the server's own environment.
    ADD COLUMN IF NOT EXISTS environment text CHECK (environment IN ('sandbox', 'production')),
    -- Apollo let this account in without premium, as it was opened while Budj.It was
    -- being tested. testing_until is the end of its grace period, once there is one.
    ADD COLUMN IF NOT EXISTS testing boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS testing_until timestamptz;

-- Replaces 006's function of the same name: each environment has its own worker.
DROP FUNCTION IF EXISTS claim_queued_connection(interval);
CREATE OR REPLACE FUNCTION claim_queued_connection(lease interval, of_environment text)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    UPDATE public.connections c SET lease_until = now() + lease, last_attempt_at = now(), fetch_at = NULL
     WHERE c.id = (
        SELECT d.id FROM public.connections d
         WHERE d.fetch_at <= now() AND d.environment = of_environment
           AND d.status NOT IN ('login_required', 'revoked')
           AND (d.lease_until IS NULL OR d.lease_until < now())
         ORDER BY d.fetch_at
         LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING c.id, c.user_id;
$$;
REVOKE ALL ON FUNCTION claim_queued_connection(interval, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_queued_connection(interval, text) TO budjit_api;
