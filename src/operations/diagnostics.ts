import { sql } from 'kysely';
import type { Environment, LiveEnvironment } from '../configuration/environment.js';
import type { Database } from '../database/database.js';
import { pendingMigrations } from '../database/migrator.js';
import { RecallTransport } from '../transport/recall/recall-transport.js';
import { checkModelAccess } from '../voice/openai/model-access.js';

const REQUEST_TIMEOUT_MILLISECONDS = 10_000;

export interface Diagnosis {
  check: string;
  passed: boolean;
  detail: string;
}

/**
 * `online` sends authenticated, read-only requests to the providers. They create nothing and
 * generate nothing, but they do use the configured keys, so they run only when asked for.
 */
export async function diagnose(environment: Environment, database: Database, online: boolean): Promise<Diagnosis[]> {
  const results = [
    await check('PostgreSQL', async () => {
      const { rows } = await sql<{ version: string }>`select current_setting('server_version') as version`.execute(database);
      return `version ${rows[0]?.version}`;
    }),
  ];
  if (results[0]?.passed !== true) return results;
  results.push(
    await check('Migrations', async () => {
      const pending = await pendingMigrations(database);
      if (pending.length > 0) throw new Error(`pending: ${pending.join(', ')}; run "meetbai migrate"`);
      return 'up to date';
    }),
  );
  if (results[1]?.passed !== true) return results;
  results.push(
    await check('Organization', async () => {
      const organization = await database.selectFrom('organization').selectAll().executeTakeFirst();
      if (organization === undefined) throw new Error('not configured; run "meetbai setup"');
      return `${organization.name}, agent ${organization.agent_name}, meeting text kept ${organization.retention_days} days`;
    }),
  );
  if (environment.MODE === 'simulated') {
    results.push({ check: 'Providers', passed: true, detail: 'simulated mode; none are contacted' });
    return results;
  }
  if (!online) {
    results.push({ check: 'Providers', passed: true, detail: 'configured; add --online to test access' });
    return results;
  }
  return [...results, ...(await Promise.all(providerChecks(environment)))];
}

function providerChecks(environment: LiveEnvironment): Promise<Diagnosis>[] {
  const models = [
    environment.OPENAI_REALTIME_MODEL,
    environment.OPENAI_TRANSCRIPTION_MODEL,
    environment.OPENAI_EXTRACTION_MODEL,
  ];
  return [
    check('Recall.ai', async () => {
      await new RecallTransport(environment).checkAccess();
      return 'key accepted';
    }),
    ...[...new Set(models)].map((model) =>
      check(`OpenAI ${model}`, async () => {
        await checkModelAccess(environment.OPENAI_API_KEY, model);
        return 'available to this key';
      }),
    ),
    check('Public address', async () => {
      const response = await fetch(new URL('/health/live', environment.PUBLIC_BASE_URL), {
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return 'reachable from this machine';
    }),
  ];
}

async function check(name: string, run: () => Promise<string>): Promise<Diagnosis> {
  try {
    return { check: name, passed: true, detail: await run() };
  } catch (error) {
    return { check: name, passed: false, detail: error instanceof Error ? error.message : 'failed' };
  }
}
