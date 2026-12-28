-- Run on a restored database, before the app starts (README, "Restore a backup").
-- A dump brings back what was erased after it was made; this erases it again.
-- Needs the table kept_events: the security_events of the database that was
-- replaced, which know what has been erased since.
BEGIN;

CREATE TEMP TABLE since ON COMMIT DROP AS
    SELECT * FROM kept_events WHERE id NOT IN (SELECT id FROM security_events);

CREATE TEMP TABLE erased ON COMMIT DROP AS
    SELECT DISTINCT user_id FROM since
     WHERE event IN ('data_erased', 'account_deleted', 'inactive_erased') AND user_id IS NOT NULL;

-- Every table that stores something per user, including ones added later.
DO $$
DECLARE t text;
BEGIN
    FOR t IN
        SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables USING (table_schema, table_name)
         WHERE c.table_schema = 'public' AND c.column_name = 'user_id' AND table_type = 'BASE TABLE'
           AND c.table_name NOT IN ('security_events', 'kept_events')
    LOOP
        EXECUTE format('DELETE FROM public.%I WHERE user_id IN (SELECT user_id FROM erased)', t);
    END LOOP;
END $$;

-- Banks that people removed themselves. Their access at Plaid has ended.
DELETE FROM connections WHERE id IN (SELECT connection_id FROM since WHERE event = 'bank_removed');

-- Some of these were signed out or revoked since. Everyone signs in again.
DELETE FROM sessions;

-- The record goes on where it stopped.
INSERT INTO security_events OVERRIDING SYSTEM VALUE SELECT * FROM since;
SELECT setval(pg_get_serial_sequence('security_events', 'id'), max(id)) FROM security_events HAVING max(id) IS NOT NULL;

SELECT count(*) AS users_erased_again FROM erased;
DROP TABLE kept_events;
COMMIT;
