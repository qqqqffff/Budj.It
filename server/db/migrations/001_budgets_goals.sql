-- 001_budgets_goals.sql: login role, budgets, goals.
--
-- Runs in Budj.It's own `budjit` database (never the Apollo SFS one), as the
-- database superuser. Idempotent: every file is re-applied on each deploy.
-- Rows are keyed by the Keycloak `sub` UUID.
--
-- budjit_api is the API's login: always subject to row-level security. Its
-- password is set by deploy/apollo-subapp.sh, never stored here.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'budjit_api') THEN
        CREATE ROLE budjit_api LOGIN;
    END IF;
END
$$;
ALTER ROLE budjit_api NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

CREATE TABLE IF NOT EXISTS budgets (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL,
    category    text NOT NULL CHECK (category IN (
                    'Housing', 'Car', 'Food', 'Utilities', 'Loans', 'Credit', 'Saving',
                    'Investments', 'Transportation', 'Entertainment', 'Subscriptions',
                    'Shopping', 'Other')),
    month       smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
    year        smallint NOT NULL CHECK (year BETWEEN 2000 AND 2200),
    limit_cents bigint NOT NULL CHECK (limit_cents >= 0),
    spent_cents bigint NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
    color       char(7) NOT NULL DEFAULT '#808080',
    currency    char(3) NOT NULL DEFAULT 'USD',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, year, month, category)
);

CREATE TABLE IF NOT EXISTS goals (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        uuid NOT NULL,
    name           text NOT NULL,
    kind           text NOT NULL CHECK (kind IN ('savings', 'debt_payoff', 'purchase', 'emergency_fund', 'custom')),
    target_cents   bigint NOT NULL CHECK (target_cents > 0),
    starting_cents bigint NOT NULL DEFAULT 0 CHECK (starting_cents >= 0),
    target_date    date,
    priority       smallint NOT NULL DEFAULT 0,
    status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'archived')),
    currency       char(3) NOT NULL DEFAULT 'USD',
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, user_id)
);
CREATE INDEX IF NOT EXISTS goals_user_idx ON goals (user_id);

-- The composite foreign key matters: FK checks ignore RLS, so a plain goal_id
-- reference would let one user attach rows to another user's goal.
CREATE TABLE IF NOT EXISTS goal_contributions (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    goal_id      uuid NOT NULL,
    user_id      uuid NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents <> 0),
    occurred_on  date NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (goal_id, user_id) REFERENCES goals (id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS goal_contributions_goal_idx
    ON goal_contributions (goal_id, occurred_on);

-- Row-level security: rows are visible only to app.current_user_id.
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['budgets', 'goals', 'goal_contributions'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_owned_by_current_user', t);
        EXECUTE format(
            'CREATE POLICY %I ON %I
                 USING      (user_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid)
                 WITH CHECK (user_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid)',
            t || '_owned_by_current_user', t);
    END LOOP;
END
$$;

GRANT USAGE ON SCHEMA public TO budjit_api;
GRANT SELECT, INSERT, UPDATE, DELETE
    ON budgets, goals, goal_contributions TO budjit_api;
