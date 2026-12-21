-- 002_banking.sql: web sessions, Plaid connections and the data cached from them.

-- ── Web sessions ─────────────────────────────────────────────────────────────
-- Looked up by the SHA-256 of an opaque cookie before the user is known, so
-- this table has no row-level security. The refresh token is AES-256-GCM sealed.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash        bytea PRIMARY KEY,
    user_id           uuid NOT NULL,
    username          text NOT NULL,
    roles             text[] NOT NULL,
    refresh_token_enc bytea NOT NULL,
    access_expires_at timestamptz NOT NULL,
    expires_at        timestamptz NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires_at);

-- ── Plaid connections (Items) ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS connections (
    id                 uuid PRIMARY KEY,
    user_id            uuid NOT NULL,
    plaid_item_id      text NOT NULL UNIQUE,
    institution_id     text,
    institution_name   text NOT NULL,
    access_token_enc   bytea NOT NULL,
    products           text[] NOT NULL DEFAULT '{}',
    sync_cursor        text,
    status             text NOT NULL DEFAULT 'ok'
                           CHECK (status IN ('ok', 'login_required', 'pending_disconnect', 'error')),
    error_code         text,
    notices            text[] NOT NULL DEFAULT '{}',
    refreshed_at       timestamptz,
    -- The daily cache: due when this passes. The worker claims due rows.
    next_refresh_at    timestamptz NOT NULL DEFAULT now(),
    -- Held while a refresh runs, so two never share one transaction cursor.
    lease_until        timestamptz,
    -- New-transaction webhooks are acted on only until then (first load, or
    -- just after a manual refresh). Otherwise data changes once a day.
    accept_updates_until timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, user_id)
);
CREATE INDEX IF NOT EXISTS connections_user_idx ON connections (user_id);
CREATE INDEX IF NOT EXISTS connections_due_idx ON connections (next_refresh_at);

-- ── Accounts ─────────────────────────────────────────────────────────────────
-- For loans and credit, current_cents is the amount owed (positive).
CREATE TABLE IF NOT EXISTS accounts (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             uuid NOT NULL,
    connection_id       uuid NOT NULL,
    plaid_account_id    text NOT NULL UNIQUE,
    name                text NOT NULL,
    official_name       text,
    mask                text,
    type                text NOT NULL,
    subtype             text,
    category            text NOT NULL
                            CHECK (category IN ('checking', 'savings', 'brokerage', 'installment', 'credit', 'other')),
    current_cents       bigint,
    available_cents     bigint,
    limit_cents         bigint,
    currency            text NOT NULL DEFAULT 'USD',
    closed              boolean NOT NULL DEFAULT false,
    refreshed_at        timestamptz,
    manual_refreshed_at timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, user_id),
    FOREIGN KEY (connection_id, user_id) REFERENCES connections (id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS accounts_user_idx ON accounts (user_id);
CREATE INDEX IF NOT EXISTS accounts_connection_idx ON accounts (connection_id);

CREATE TABLE IF NOT EXISTS balance_snapshots (
    account_id      uuid NOT NULL,
    user_id         uuid NOT NULL,
    day             date NOT NULL,
    current_cents   bigint NOT NULL,
    PRIMARY KEY (account_id, day),
    FOREIGN KEY (account_id, user_id) REFERENCES accounts (id, user_id) ON DELETE CASCADE
);

-- amount_cents keeps Plaid's sign: positive leaves the account, negative arrives.
CREATE TABLE IF NOT EXISTS transactions (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id              uuid NOT NULL,
    account_id           uuid NOT NULL,
    plaid_transaction_id text NOT NULL UNIQUE,
    amount_cents         bigint NOT NULL,
    currency             text NOT NULL DEFAULT 'USD',
    date                 date NOT NULL,
    name                 text NOT NULL,
    merchant_name        text,
    category             text,
    category_detail      text,
    pending              boolean NOT NULL,
    FOREIGN KEY (account_id, user_id) REFERENCES accounts (id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS transactions_account_date_idx ON transactions (account_id, date DESC);

-- One row per loan or credit account, normalised across Plaid's five shapes.
CREATE TABLE IF NOT EXISTS liabilities (
    account_id                 uuid PRIMARY KEY,
    user_id                    uuid NOT NULL,
    kind                       text NOT NULL
                                   CHECK (kind IN ('credit', 'line_of_credit', 'student', 'mortgage', 'loan')),
    interest_rate              numeric(8, 4),
    interest_rate_type         text,
    next_payment_due_date      date,
    next_payment_cents         bigint,
    last_payment_cents         bigint,
    last_payment_date          date,
    last_statement_cents       bigint,
    last_statement_date        date,
    outstanding_interest_cents bigint,
    ytd_interest_cents         bigint,
    ytd_principal_cents        bigint,
    origination_cents          bigint,
    origination_date           date,
    payoff_date                date,
    past_due_cents             bigint,
    is_overdue                 boolean NOT NULL DEFAULT false,
    status_text                text,
    plan_text                  text,
    aprs                       jsonb NOT NULL DEFAULT '[]',
    updated_at                 timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (account_id, user_id) REFERENCES accounts (id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS holdings (
    account_id       uuid NOT NULL,
    user_id          uuid NOT NULL,
    security_id      text NOT NULL,
    name             text NOT NULL,
    ticker           text,
    type             text,
    quantity         double precision NOT NULL,
    price            double precision,
    value_cents      bigint NOT NULL,
    cost_basis_cents bigint,
    PRIMARY KEY (account_id, security_id),
    FOREIGN KEY (account_id, user_id) REFERENCES accounts (id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS recurring_streams (
    stream_id           text PRIMARY KEY,
    account_id          uuid NOT NULL,
    user_id             uuid NOT NULL,
    direction           text NOT NULL CHECK (direction IN ('in', 'out')),
    name                text NOT NULL,
    category            text,
    category_detail     text,
    frequency           text NOT NULL,
    last_cents          bigint NOT NULL,
    average_cents       bigint NOT NULL,
    last_date           date NOT NULL,
    predicted_next_date date,
    transaction_ids     text[] NOT NULL,
    FOREIGN KEY (account_id, user_id) REFERENCES accounts (id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS recurring_streams_account_idx ON recurring_streams (account_id);

DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['connections', 'accounts', 'balance_snapshots', 'transactions',
                             'liabilities', 'holdings', 'recurring_streams'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_owned_by_current_user', t);
        EXECUTE format(
            'CREATE POLICY %I ON %I
                 USING      (user_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid)
                 WITH CHECK (user_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid)',
            t || '_owned_by_current_user', t);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO budjit_api', t);
    END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO budjit_api;

-- ── The only two cross-user operations ───────────────────────────────────────
-- Background work starts without a user. These SECURITY DEFINER functions reveal
-- just an id and its owner; everything after that runs under the owner's RLS.

-- Claims one connection whose daily refresh is due and leases it.
CREATE OR REPLACE FUNCTION claim_due_connection(lease interval)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    UPDATE public.connections c SET lease_until = now() + lease
     WHERE c.id = (
        SELECT d.id FROM public.connections d
         WHERE d.next_refresh_at <= now()
           AND d.status <> 'login_required'
           AND (d.lease_until IS NULL OR d.lease_until < now())
         ORDER BY d.next_refresh_at
         LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING c.id, c.user_id;
$$;

CREATE OR REPLACE FUNCTION connection_owner(item text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT user_id FROM public.connections WHERE plaid_item_id = item;
$$;

REVOKE ALL ON FUNCTION claim_due_connection(interval), connection_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_due_connection(interval), connection_owner(text) TO budjit_api;
