import type { OnApplicationShutdown } from '@nestjs/common';
import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import pg from 'pg';
import type { Schema } from './schema.js';

const DATE_TYPE = 1082;

/** Injectable by type. Owns the connection pool and closes it at shutdown. */
export class Database extends Kysely<Schema> implements OnApplicationShutdown {
  constructor(connectionString: string) {
    super({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          connectionString,
          connectionTimeoutMillis: 5_000,
          statement_timeout: 10_000,
          types: {
            // A due date is a calendar day. Parsing it as an instant would shift it by the server's time zone.
            getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
              oid === DATE_TYPE
                ? (value: string) => value
                : (pg.types.getTypeParser as (oid: number, format?: string) => unknown)(oid, format)) as never,
          },
        }),
      }),
    });
  }

  async onApplicationShutdown() {
    await this.destroy();
  }
}

/** Accepted by every query helper so it can join a caller's transaction. */
export type Queryable = Kysely<Schema> | Transaction<Schema>;
