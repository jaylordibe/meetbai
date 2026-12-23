import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { Database } from '../../src/database/database.js';
import { applyMigrations } from '../../src/database/migrator.js';

export const TEMPLATE_DATABASE = 'meetbai_template';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
}

/** One throwaway server per run. Each test file copies the migrated template, so files never share data. */
export default async function setup(project: TestProject) {
  const container = await new PostgreSqlContainer('postgres:18.3').withDatabase(TEMPLATE_DATABASE).start();
  const database = new Database(container.getConnectionUri());
  await applyMigrations(database);
  await database.destroy();
  project.provide('postgresUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
