import { ReconnectNeeded, refreshConnection, type RefreshDeps } from './refresh.js';

/**
 * Daily refresh. Every connection carries its own due time in the database, so
 * restarts and extra replicas neither skip nor repeat a refresh.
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
      .catch((err) => console.error('refresh worker:', (err as Error).message))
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

  /** Refreshes everything currently due. */
  async drain(): Promise<void> {
    await this.deps.db.query('DELETE FROM sessions WHERE expires_at < now()');
    for (;;) {
      const { rows } = await this.deps.db.query("SELECT * FROM claim_due_connection(interval '10 minutes')");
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
