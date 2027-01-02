import type pg from 'pg';

/** Everything that is recorded. Add a name here before recording something new. */
export type SecurityEventName =
  | 'signed_in' | 'sign_in_refused' | 'signed_out' | 'access_refused' | 'sessions_revoked'
  | 'terms_accepted' | 'environment_switched'
  | 'bank_linked' | 'bank_reconnected' | 'bank_removed' | 'bank_permission_revoked'
  | 'data_exported' | 'data_erased' | 'account_deleted' | 'inactive_erased';

export interface SecurityEvent {
  event: SecurityEventName;
  userId?: string;
  connectionId?: string;
  /** req.ip; absent for background work. */
  ip?: string;
}

/**
 * Appends to security_events and writes the same fields as one JSON line to
 * stdout. The type is the guard on content: there is nowhere to put a name, an
 * institution, an amount, a token or a code. Pass the transaction's client when
 * there is one, so the event and the change it describes commit together.
 */
export async function recordEvent(db: Pick<pg.Pool | pg.PoolClient, 'query'>, e: SecurityEvent): Promise<void> {
  await db.query(
    'INSERT INTO security_events (event, user_id, connection_id, ip) VALUES ($1, $2, $3, $4)',
    [e.event, e.userId ?? null, e.connectionId ?? null, e.ip ?? null],
  );
  console.log(JSON.stringify({
    security_event: e.event, at: new Date().toISOString(), user_id: e.userId, connection_id: e.connectionId, ip: e.ip,
  }));
}
