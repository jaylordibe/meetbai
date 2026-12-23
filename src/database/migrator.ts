import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import { type Migration, Migrator } from 'kysely/migration';
import type { Database } from './database.js';

const MIGRATIONS_DIRECTORY = join(import.meta.dirname, '../../migrations');

function createMigrator(database: Database): Migrator {
  return new Migrator({
    db: database,
    provider: {
      async getMigrations() {
        const migrations: Record<string, Migration> = {};
        for (const fileName of (await readdir(MIGRATIONS_DIRECTORY)).filter((name) => name.endsWith('.sql'))) {
          const statements = await readFile(join(MIGRATIONS_DIRECTORY, fileName), 'utf8');
          migrations[fileName.replace(/\.sql$/, '')] = {
            up: async (connection) => {
              await sql.raw(statements).execute(connection);
            },
          };
        }
        return migrations;
      },
    },
  });
}

export async function applyMigrations(database: Database): Promise<string[]> {
  const { error, results } = await createMigrator(database).migrateToLatest();
  if (error !== undefined) throw error instanceof Error ? error : new Error('Migration failed');
  return (results ?? []).map((result) => result.migrationName);
}

export async function pendingMigrations(database: Database): Promise<string[]> {
  const migrations = await createMigrator(database).getMigrations();
  return migrations.filter((migration) => migration.executedAt === undefined).map((migration) => migration.name);
}
