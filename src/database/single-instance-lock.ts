import pg from 'pg';

const LOCK_KEY = 7_263_514_201;

/**
 * Live conversations are held in memory, so two servers on one database would both answer
 * in the same meeting. PostgreSQL releases the lock itself if this process dies.
 */
export class SingleInstanceLock {
  private constructor(private readonly client: pg.Client) {}

  static async acquire(connectionString: string, onLost: () => void): Promise<SingleInstanceLock | undefined> {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000, keepAlive: true });
    await client.connect();
    const result = await client.query<{ locked: boolean }>('select pg_try_advisory_lock($1) as locked', [LOCK_KEY]);
    if (result.rows[0]?.locked !== true) {
      await client.end();
      return undefined;
    }
    client.once('error', onLost);
    return new SingleInstanceLock(client);
  }

  async release(): Promise<void> {
    this.client.removeAllListeners('error');
    this.client.on('error', () => undefined);
    await this.client.end();
  }
}
