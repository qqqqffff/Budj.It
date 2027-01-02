import type { Environment } from '../db.js';
import { describePlaidError } from './client.js';
import { ReconnectNeeded, refreshConnection, type RefreshDeps } from './refresh.js';

/** Bank linking in one environment. */
export type Bank = RefreshDeps & { worker: Worker };
export type Banks = Partial<Record<Environment, Bank>>;

/**
 * Fetches what a visit, a new link or a webhook has queued in one environment. The queue is
 * connections.fetch_at in the database, so extra replicas never repeat a fetch.
 * Nothing is fetched on a schedule, and a failed fetch waits for the next visit.
 */
export class Worker {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private again = false;

  constructor(private deps: RefreshDeps) {}

  start(): void {
    this.timer = setInterval(() => this.kick(), 30_000);
    this.kick();
  }

  /** Run now, or once more after the current pass. */
  kick(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.drain()
      .catch((err) => console.error('refresh worker:', describePlaidError(err)))
      .finally(() => {
        this.running = undefined;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.again = false;
    await this.running;
  }

  /** Fetches everything currently queued. */
  async drain(): Promise<void> {
    await this.deps.db.query('DELETE FROM sessions WHERE expires_at < now()');
    for (;;) {
      const { rows } = await this.deps.db.query("SELECT * FROM claim_queued_connection(interval '10 minutes', $1)", [this.deps.environment]);
      if (!rows[0]) return;
      try {
        await refreshConnection(this.deps, rows[0].user_id, rows[0].id);
      } catch (err) {
        // Already logged and recorded on the connection; carry on with the rest.
        if (!(err instanceof ReconnectNeeded)) continue;
      }
    }
  }
}
