import type { Queryable } from '../database/database.js';

/** Call in the same transaction as any change that narrows access or removes evidence. */
export async function raiseAccessVersion(connection: Queryable): Promise<void> {
  await connection
    .updateTable('organization')
    .set((expression) => ({ access_version: expression('access_version', '+', '1') }))
    .execute();
}

export async function currentAccessVersion(connection: Queryable): Promise<string> {
  const organization = await connection
    .selectFrom('organization')
    .select('access_version')
    .executeTakeFirstOrThrow();
  return organization.access_version;
}
