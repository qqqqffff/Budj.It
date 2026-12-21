import pg from 'pg';

// BIGINT (money in cents) arrives as a string by default. Inputs are capped well
// inside Number's safe integer range, so read it back as a number.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);
// Keep DATE as 'YYYY-MM-DD' instead of a local-midnight Date.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export type Db = pg.Pool;

export function createPool(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on('error', (err) => console.error('idle database connection failed:', err.message));
  return pool;
}

/** Superusers and BYPASSRLS roles skip row-level security, so refuse to run as one. */
export async function assertRlsEnforced(pool: Db): Promise<void> {
  const { rows } = await pool.query(
    'SELECT rolsuper OR rolbypassrls AS bypasses FROM pg_roles WHERE rolname = current_user',
  );
  if (rows[0]?.bypasses !== false) {
    throw new Error('database role bypasses row-level security; connect as budjit_api');
  }
}

/** Runs fn in a transaction whose row-level security is scoped to userId. */
export async function withUser<T>(
  pool: Db,
  userId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}
