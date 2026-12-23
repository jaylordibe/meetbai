import 'reflect-metadata';
import { loadEnvironment, secretValues } from './configuration/environment.js';
import { Database } from './database/database.js';
import { pendingMigrations } from './database/migrator.js';
import { SingleInstanceLock } from './database/single-instance-lock.js';
import { createLogger } from './observability/logger.js';
import { createServer } from './server.js';

try {
  const environment = loadEnvironment();
  const logger = createLogger(environment.LOG_LEVEL, secretValues(environment));
  try {
    const database = new Database(environment.DATABASE_URL);
    const pending = await pendingMigrations(database).finally(() => database.destroy());
    if (pending.length > 0) throw new Error(`Run "meetbai migrate" first. Pending: ${pending.join(', ')}`);

    const lock = await SingleInstanceLock.acquire(environment.DATABASE_URL, () => {
      logger.fatal('The single-instance lock was lost; stopping so two servers never share a meeting');
      process.exit(1);
    });
    if (lock === undefined) throw new Error('Another Meetbai server is already using this database');

    const server = await createServer(environment, logger);
    // NestJS ends a process by re-raising the signal, which does nothing for process 1 in a container.
    const stop = async (signal: string) => {
      logger.info({ signal }, 'Stopping');
      await server.close();
      await lock.release();
      process.exit(0);
    };
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => {
        stop(signal).catch((error: unknown) => {
          logger.fatal({ error }, 'Meetbai could not stop cleanly');
          process.exit(1);
        });
      });
    }
    await server.listen(environment.PORT);
    logger.info({ mode: environment.MODE, port: environment.PORT }, 'Meetbai is running');
  } catch (error) {
    logger.fatal({ error }, 'Meetbai could not start');
    // Parts that did start would otherwise keep running, hold the lock and join meetings.
    process.exit(1);
  }
} catch (error) {
  // Configuration errors name variables only, so they are safe before the redacting logger exists.
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 1;
}
