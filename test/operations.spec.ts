import { Readable, Writable } from 'node:stream';
import { sql } from 'kysely';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentAccessVersion } from '../src/authorization/access-version.js';
import { type Environment, loadEnvironment } from '../src/configuration/environment.js';
import { Database, type Queryable } from '../src/database/database.js';
import { SingleInstanceLock } from '../src/database/single-instance-lock.js';
import { MeetingTranscript } from '../src/knowledge/meeting-transcript.js';
import { MeetingSignals } from '../src/meetings/meeting-signals.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { AuditTrail } from '../src/observability/audit-trail.js';
import { MeetingControl } from '../src/operations/meetings.js';
import { OrganizationSetup } from '../src/operations/organization.js';
import { simulateMeeting } from '../src/operations/simulation.js';
import { createDatabaseUrl } from './support/database.js';

let url: string;
let database: Database;
let setup: OrganizationSetup;
beforeAll(async () => {
  url = await createDatabaseUrl();
  database = new Database(url);
  setup = new OrganizationSetup(database, 'operator:test');
});
afterAll(() => database.destroy());

describe('setup', () => {
  it('says what to do when a meeting is started before anything is configured', async () => {
    await expect(new MeetingControl(database, 'operator:test').start('weekly', 'simulated')).rejects.toThrow('meetbai setup');
  });

  it('refuses to guess how long meeting text is kept', async () => {
    await expect(setup.configure({ name: 'Example Org', agentName: 'Aria' })).rejects.toThrow('--retention-days');
    await setup.configure({ name: 'Example Org', agentName: 'Aria', retentionDays: 30 });
    await setup.configure({ aliases: ['Arya'] });
    expect(await database.selectFrom('organization').selectAll().execute()).toMatchObject([
      { name: 'Example Org', agent_name: 'Aria', agent_aliases: ['Arya'], retention_days: 30 },
    ]);
  });

  it('rejects links that are not Google Meet rooms, and names that repeat', async () => {
    await setup.addScope('product', 'Product');
    await expect(setup.addScope('product', 'Again')).rejects.toThrow('already exists');
    await expect(setup.addScope('Not Valid', 'x')).rejects.toThrow('lower-case');
    const series = {
      slug: 'weekly',
      name: 'Weekly sync',
      meetingUrl: 'https://meet.google.com.attacker.test/abc-defg-hij',
      audienceRule: 'name_list' as const,
      scopes: ['product'],
      expectedNames: ['Dana'],
    };
    await expect(setup.addSeries(series)).rejects.toThrow('Google Meet');
    await expect(setup.addSeries({ ...series, meetingUrl: 'https://meet.google.com/abc-defg-hij', scopes: ['none'] })).rejects.toThrow('No scope');
    expect(await setup.series()).toEqual([]);
    await setup.addSeries({ ...series, meetingUrl: 'https://meet.google.com/abc-defg-hij' });
    expect(await setup.series()).toMatchObject([{ slug: 'weekly', scopes: 'product' }]);
  });

  it('signals running meetings when access narrows, not when it widens', async () => {
    const before = await currentAccessVersion(database);
    await setup.expect('weekly', 'Lee');
    await setup.grantScope('weekly', 'product');
    expect(await currentAccessVersion(database)).toBe(before);
    await setup.unexpect('weekly', 'LEE');
    await setup.revokeScope('weekly', 'product');
    expect(Number(await currentAccessVersion(database))).toBe(Number(before) + 2);
    await setup.grantScope('weekly', 'product');
  });
});

describe('changes during a meeting', () => {
  it('restricts the running transcript as much as what the agent may now say in it', async () => {
    await setup.addScope('legal', 'Legal');
    const { id } = await new MeetingControl(database, 'operator:test').start('weekly', 'simulated');
    const transcript = new MeetingTranscript(database, new AuditTrail(database));
    await transcript.record(id, { speaker: 'Dana', text: 'Hello', spokenAt: new Date() });
    const before = await currentAccessVersion(database);
    await setup.grantScope('weekly', 'legal');
    expect(await currentAccessVersion(database)).not.toBe(before);
    const scopes = await database.selectFrom('source_scope').innerJoin('scope', 'scope.id', 'scope_id').select('slug').orderBy('slug').execute();
    expect(scopes.map((scope) => scope.slug)).toEqual(['legal', 'product']);
    await expect(setup.configure({ searchLanguage: 'german' })).rejects.toThrow('while a meeting is running');
    await transcript.forget(id);
    await setup.revokeScope('weekly', 'legal');
    await new Occurrences(database, new MeetingSignals()).apply(id, 'ended');
    await setup.configure({ searchLanguage: 'german' });
  });

  /** Holds a transaction open while something else runs into it. */
  const whileOpen = async (inside: (transaction: Queryable) => Promise<unknown>, meanwhile: () => Promise<unknown>) => {
    let waiting: Promise<unknown> = Promise.resolve();
    await database.transaction().execute(async (transaction) => {
      await inside(transaction);
      waiting = meanwhile();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await waiting;
  };

  it('also restricts a transcript whose first words are being stored at that moment', async () => {
    const { id } = await new MeetingControl(database, 'operator:test').start('weekly', 'simulated');
    await whileOpen(
      async (transaction) => {
        await transaction.selectFrom('meeting_occurrence').select('id').where('id', '=', id).forUpdate().execute();
        const { id: sourceId } = await transaction
          .insertInto('source')
          .values({ kind: 'meeting_transcript', title: 'Weekly', origin: 'test', occurred_at: new Date(), occurrence_id: id, extraction_state: 'waiting' })
          .returning('id')
          .executeTakeFirstOrThrow();
        const product = await transaction.selectFrom('scope').select('id').where('slug', '=', 'product').executeTakeFirstOrThrow();
        await transaction.insertInto('source_scope').values({ source_id: sourceId, scope_id: product.id }).execute();
      },
      () => setup.grantScope('weekly', 'legal'),
    );
    expect(await database.selectFrom('source_scope').selectAll().execute()).toHaveLength(2);
    await new MeetingTranscript(database, new AuditTrail(database)).forget(id);
    await setup.revokeScope('weekly', 'legal');
    await new Occurrences(database, new MeetingSignals()).apply(id, 'ended');
  });

  it('indexes text again that was being stored while the search language changed', async () => {
    const { id: sourceId } = await database
      .insertInto('source')
      .values({ kind: 'document', title: 'Note', origin: 'test', occurred_at: new Date(), extraction_state: 'not_applicable' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await whileOpen(
      (transaction) =>
        transaction
          .insertInto('passage')
          .values({ source_id: sourceId, position: 1, body: 'meetings', search: sql<string>`to_tsvector('english', 'meetings')` })
          .execute(),
      () => setup.configure({ searchLanguage: 'simple' }),
    );
    const { rows } = await sql`select from passage where source_id = ${sourceId} and search @@ to_tsquery('simple', 'meetings')`.execute(database);
    expect(rows).toHaveLength(1);
    await database.deleteFrom('source').where('id', '=', sourceId).execute();
  });

  it('signals running meetings when the audience rule changes', async () => {
    const before = await currentAccessVersion(database);
    await setup.setAudienceRule('weekly', 'name_list');
    expect(await currentAccessVersion(database)).not.toBe(before);
  });
});

describe('simulated meeting', () => {
  const simulate = async (...lines: string[]) => {
    let output = '';
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        output += chunk.toString();
        done();
      },
    });
    const environment = loadEnvironment({ DATABASE_URL: url });
    await simulateMeeting(environment, pino({ level: 'silent' }), 'operator:test', 'weekly', Readable.from(lines.map((line) => `${line}\n`)), sink);
    return output;
  };

  it('holds a whole meeting without a provider and records the audit trail', async () => {
    const output = await simulate('/join Dana', 'Dana: We ship on Friday.', 'Dana: Aria, are you there?');
    expect(output).toContain('AI participant');
    expect(output.match(/^Aria: /gm)).toHaveLength(2);
    const [latest] = await new MeetingControl(database, 'operator:test').list(1);
    expect(latest?.state).toBe('ended');
    const shown = await new MeetingControl(database, 'operator:test').show(latest?.id ?? '');
    expect(shown.transcript.map((passage) => [passage.speaker, passage.body])).toEqual([
      ['Dana', 'We ship on Friday.'],
      ['Dana', 'Aria, are you there?'],
    ]);
    const audit = await database.selectFrom('audit_event').selectAll().execute();
    expect(JSON.stringify(audit)).not.toContain('Friday');
  });

  it('is refused in live mode, where invented speech would become evidence', async () => {
    const live = { ...loadEnvironment({ DATABASE_URL: url }), MODE: 'live' } as Environment;
    const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
    await expect(simulateMeeting(live, pino({ level: 'silent' }), 'operator:test', 'weekly', Readable.from([]), nowhere)).rejects.toThrow('live mode');
  });

  it('does not let stored text control the terminal', async () => {
    const output = await simulate('/join Dana', '/join Mal\u001b[2Jory');
    expect(output).toContain("don't recognize Mal [2Jory");
    expect(output).not.toContain('\u001b');
  });

  it('pauses memory aloud when someone unlisted joins, and deletes the transcript on objection', async () => {
    const output = await simulate('/join Dana', '/join Stranger', '/chat Stranger: Aria, stop recording');
    expect(output).toContain("don't recognize Stranger");
    expect(output).toContain('deleted the transcript');
  });
});

it('lets only one server use a database', async () => {
  const first = await SingleInstanceLock.acquire(url, () => undefined);
  expect(first).toBeDefined();
  expect(await SingleInstanceLock.acquire(url, () => undefined)).toBeUndefined();
  await first?.release();
  const second = await SingleInstanceLock.acquire(url, () => undefined);
  expect(second).toBeDefined();
  await second?.release();
});
