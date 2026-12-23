#!/usr/bin/env node
import 'reflect-metadata';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { Command, InvalidArgumentError, Option } from 'commander';
import { type Environment, InvalidEnvironmentError, loadEnvironment, secretValues } from './configuration/environment.js';
import { Database } from './database/database.js';
import { applyMigrations } from './database/migrator.js';
import type { AudienceRule, ReviewState, SourceKind } from './database/schema.js';
import { Retention } from './knowledge/retention.js';
import { LARGEST_IMPORT_BYTES, SourceError, SourceLibrary } from './knowledge/source-library.js';
import { InvalidMeetingUrlError } from './meetings/meeting-url.js';
import { AuditTrail } from './observability/audit-trail.js';
import { createLogger } from './observability/logger.js';
import { diagnose } from './operations/diagnostics.js';
import { MeetingControl } from './operations/meetings.js';
import { OperatorError, OrganizationSetup, scopeId } from './operations/organization.js';
import { printable } from './operations/terminal.js';
import { RecordReview, requireId } from './operations/review.js';
import { simulateMeeting } from './operations/simulation.js';

const print = (line: string) => process.stdout.write(`${printable(line)}
`);
const collect = (value: string, previous: string[]) => [...previous, value];
const wholeNumber = (value: string) => {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('Expected a whole number.');
  return Number(value);
};
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const calendarDay = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || isoDay(date) !== value) throw new InvalidArgumentError('Expected a date as YYYY-MM-DD.');
  return value;
};

/** Stops reading at the limit, so a wrong file cannot fill memory. */
async function readImport(file: string): Promise<string> {
  const handle = file === '-' ? undefined : await open(file).catch(() => undefined);
  if (file !== '-' && handle === undefined) throw new OperatorError(`Cannot open ${file}`);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of (handle?.createReadStream() ?? process.stdin) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > LARGEST_IMPORT_BYTES) throw new OperatorError('The file is larger than 2 MB');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new OperatorError('The file is not UTF-8 text');
  }
}

const audienceOption = () =>
  new Option('--audience <rule>', 'who may hear this series\' memory: anyone the host admits, or only listed names').choices([
    'host_admitted',
    'name_list',
  ] satisfies AudienceRule[]);

interface OperatorContext {
  environment: Environment;
  database: Database;
  actor: string;
}

async function withDatabase(work: (context: OperatorContext) => Promise<void>): Promise<void> {
  const environment = loadEnvironment();
  const database = new Database(environment.DATABASE_URL);
  try {
    await work({ environment, database, actor: `operator:${environment.OPERATOR_NAME ?? 'unnamed'}` });
  } finally {
    await database.destroy();
  }
}

const program = new Command('meetbai').description('Operate a Meetbai installation').showHelpAfterError();

program
  .command('migrate')
  .description('apply pending database migrations')
  .action(() =>
    withDatabase(async ({ database }) => {
      const applied = await applyMigrations(database);
      print(applied.length === 0 ? 'Already up to date' : `Applied: ${applied.join(', ')}`);
    }),
  );

program
  .command('setup')
  .description('name the organization and its agent; run again to change a setting')
  .option('--organization <name>')
  .option('--agent-name <name>', 'the name people say to address it')
  .option('--alias <name>', 'another spelling speech recognition may produce; repeatable', collect, [])
  .option('--retention-days <days>', 'how long meeting text is kept; 0 keeps no live transcripts', wholeNumber)
  .option('--search-language <name>', 'PostgreSQL text search configuration')
  .action((options: { organization?: string; agentName?: string; alias: string[]; retentionDays?: number; searchLanguage?: string }) =>
    withDatabase(async ({ database, actor }) => {
      await new OrganizationSetup(database, actor).configure({
        ...(options.organization === undefined ? {} : { name: options.organization }),
        ...(options.agentName === undefined ? {} : { agentName: options.agentName }),
        ...(options.alias.length === 0 ? {} : { aliases: options.alias }),
        ...(options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays }),
        ...(options.searchLanguage === undefined ? {} : { searchLanguage: options.searchLanguage }),
      });
      print('Saved');
    }),
  );

program
  .command('doctor')
  .description('check configuration and connectivity')
  .option('--online', 'also send read-only requests to the providers with the configured keys', false)
  .action((options: { online: boolean }) =>
    withDatabase(async ({ environment, database }) => {
      const results = await diagnose(environment, database, options.online);
      for (const { check, passed, detail } of results) print(`${passed ? 'ok  ' : 'FAIL'}  ${check}: ${detail}`);
      if (results.some((result) => !result.passed)) process.exitCode = 1;
    }),
  );

const scope = program.command('scope').description('teams or projects that knowledge belongs to');
scope
  .command('add <slug> <name>')
  .action((slug: string, name: string) =>
    withDatabase(async ({ database, actor }) => {
      await new OrganizationSetup(database, actor).addScope(slug, name);
      print(`Added ${slug}`);
    }),
  );
scope.command('list').action(() =>
  withDatabase(async ({ database, actor }) => {
    for (const entry of await new OrganizationSetup(database, actor).scopes()) print(`${entry.slug}\t${entry.name}`);
  }),
);

const series = program.command('series').description('recurring meetings and what each may use');
series
  .command('add <slug> <name>')
  .requiredOption('--url <link>', 'Google Meet link')
  .addOption(audienceOption().makeOptionMandatory())
  .option('--scope <slug>', 'knowledge this meeting may speak aloud; repeatable', collect, [])
  .option('--expect <name>', 'display name of someone who may hear it; repeatable', collect, [])
  .action((slug: string, name: string, options: { url: string; audience: AudienceRule; scope: string[]; expect: string[] }) =>
    withDatabase(async ({ database, actor }) => {
      await new OrganizationSetup(database, actor).addSeries({
        slug,
        name,
        meetingUrl: options.url,
        audienceRule: options.audience,
        scopes: options.scope,
        expectedNames: options.expect,
      });
      print(`Added ${slug}`);
      if (options.scope.length === 0) print('It has no scope, so no meeting can recall what is said in it. Use "series grant" before the first one.');
    }),
  );
series.command('list').action(() =>
  withDatabase(async ({ database, actor }) => {
    for (const entry of await new OrganizationSetup(database, actor).series()) {
      print(`${entry.slug}\t${entry.name}\t${entry.audience_rule}\t${entry.scopes ?? 'no scopes'}\t${entry.conference_url}`);
    }
  }),
);
const seriesChange = (
  signature: string,
  description: string,
  change: (setup: OrganizationSetup, slug: string, value: string) => Promise<void>,
) =>
  series
    .command(signature)
    .description(description)
    .action((slug: string, value: string) =>
      withDatabase(async ({ database, actor }) => {
        await change(new OrganizationSetup(database, actor), slug, value);
        print('Saved');
      }),
    );
seriesChange('grant <series> <scope>', 'let a series use a scope', (setup, slug, value) => setup.grantScope(slug, value));
seriesChange('revoke <series> <scope>', 'stop a series using a scope, also in a running meeting', (setup, slug, value) =>
  setup.revokeScope(slug, value),
);
seriesChange('expect <series> <name>', 'add someone to the name list', (setup, slug, value) => setup.expect(slug, value));
seriesChange('unexpect <series> <name>', 'remove someone from the name list', (setup, slug, value) => setup.unexpect(slug, value));
series
  .command('audience <series>')
  .description('change who may hear memory')
  .addOption(audienceOption().makeOptionMandatory())
  .action((slug: string, options: { audience: AudienceRule }) =>
    withDatabase(async ({ database, actor }) => {
      await new OrganizationSetup(database, actor).setAudienceRule(slug, options.audience);
      print('Saved');
    }),
  );

const meeting = program.command('meeting').description('start, watch and stop meetings');
meeting
  .command('start <series>')
  .description('ask the running server to join now; in live mode this is billed')
  .action((slug: string) =>
    withDatabase(async ({ environment, database, actor }) => {
      const transport = environment.MODE === 'live' ? 'recall' : 'simulated';
      const { id, created } = await new MeetingControl(database, actor).start(slug, transport);
      print(created ? `Requested ${id}` : `Already in that room: ${id}`);
    }),
  );
meeting
  .command('stop <id>')
  .description('leave the meeting')
  .action((id: string) =>
    withDatabase(async ({ database, actor }) => {
      await new MeetingControl(database, actor).stop(id);
      print('Stop requested');
    }),
  );
meeting
  .command('admit <id> <name>')
  .description('let one unlisted person hear memory, in this meeting only')
  .action((id: string, name: string) =>
    withDatabase(async ({ database, actor }) => {
      await new MeetingControl(database, actor).admit(id, name);
      print('Saved; applies from the next question');
    }),
  );
meeting
  .command('list')
  .option('--limit <count>', 'how many to show', wholeNumber, 20)
  .action((options: { limit: number }) =>
    withDatabase(async ({ database, actor }) => {
      for (const entry of await new MeetingControl(database, actor).list(options.limit)) {
        const reason = entry.state_reason === null ? '' : ` (${entry.state_reason})`;
        print(`${entry.id}\t${entry.requested_at.toISOString()}\t${entry.slug}\t${entry.state}${reason}`);
      }
    }),
  );
meeting.command('show <id>').action((id: string) =>
  withDatabase(async ({ database, actor }) => {
    const { occurrence, participants, transcript } = await new MeetingControl(database, actor).show(id);
    print(`State: ${occurrence.state}${occurrence.state_reason === null ? '' : ` (${occurrence.state_reason})`}`);
    print(`Answers given: ${occurrence.response_count}`);
    for (const participant of participants) print(`${participant.present ? 'present' : 'left   '}  ${participant.display_name}`);
    for (const passage of transcript) print(`${passage.id}  ${passage.speaker ?? 'Unknown speaker'}: ${passage.body}`);
  }),
);

program
  .command('simulate <series>')
  .description('hold a meeting in this terminal; contacts no provider')
  .action((slug: string) =>
    withDatabase(async ({ environment, actor }) => {
      const logger = createLogger('error', secretValues(environment));
      await simulateMeeting(environment, logger, actor, slug, process.stdin, process.stdout);
    }),
  );

const source = program.command('source').description('evidence the agent may answer from');
source
  .command('import <file>')
  .description('add a transcript, notes or a document as text, Markdown or WebVTT; "-" reads standard input')
  .addOption(
    new Option('--kind <kind>', 'in live mode, transcripts and notes are also sent to OpenAI to find commitments')
      .choices(['meeting_transcript', 'meeting_notes', 'document'] satisfies SourceKind[])
      .makeOptionMandatory(),
  )
  .requiredOption('--title <title>', 'named when the agent cites it')
  .requiredOption('--date <date>', 'when it happened or was written, as YYYY-MM-DD', calendarDay)
  .requiredOption('--scope <slug>', 'who it belongs to; a meeting needs every one of them; repeatable', collect, [])
  .action((file: string, options: { kind: SourceKind; title: string; date: string; scope: string[] }) =>
    withDatabase(async ({ database, actor }) => {
      const text = await readImport(file);
      const scopeIds = await Promise.all(options.scope.map((slug) => scopeId(database, slug)));
      const imported = await new SourceLibrary(database, new AuditTrail(database)).import(
        {
          kind: options.kind,
          title: options.title,
          origin: file === '-' ? 'standard input' : basename(file),
          occurredAt: new Date(`${options.date}T00:00:00Z`),
          scopeIds,
          text,
        },
        actor,
      );
      print(`Imported ${imported.id} (${imported.passages} passages)`);
    }),
  );
source
  .command('list')
  .option('--limit <count>', 'how many to show', wholeNumber, 50)
  .action((options: { limit: number }) =>
    withDatabase(async ({ database }) => {
      for (const entry of await new SourceLibrary(database, new AuditTrail(database)).list(options.limit)) {
        const state = entry.expired_at === null ? entry.extraction_state : 'expired';
        print(`${entry.id}\t${isoDay(entry.occurred_at)}\t${entry.kind}\t${entry.scopes ?? 'no scopes'}\t${state}\t${entry.title}`);
      }
    }),
  );
source.command('show <id>').action((id: string) =>
  withDatabase(async ({ database }) => {
    for (const passage of await new SourceLibrary(database, new AuditTrail(database)).passages(requireId(id))) {
      const corrected = passage.corrected_at === null ? '' : ' [corrected]';
      print(`${passage.id}  ${passage.speaker === null ? '' : `${passage.speaker}: `}${passage.body}${corrected}`);
    }
  }),
);
source
  .command('correct <passage-id> <text>')
  .description('replace what a passage says; records that relied on the old words are withdrawn')
  .action((id: string, text: string) =>
    withDatabase(async ({ database, actor }) => {
      await new SourceLibrary(database, new AuditTrail(database)).correct(requireId(id), text, actor);
      print('Corrected');
    }),
  );
source
  .command('delete <id>')
  .description('delete a source and everything derived only from it; cannot be undone')
  .action((id: string) =>
    withDatabase(async ({ database, actor }) => {
      await new SourceLibrary(database, new AuditTrail(database)).remove(requireId(id), actor);
      print('Deleted');
    }),
  );
source
  .command('retry <id>')
  .description('look for commitments again after repeated failures')
  .action((id: string) =>
    withDatabase(async ({ database, actor }) => {
      await new SourceLibrary(database, new AuditTrail(database)).retryExtraction(requireId(id), actor);
      print('Queued');
    }),
  );

const stateOption = () =>
  new Option('--state <state>', 'only these').choices(['proposed', 'confirmed', 'rejected'] satisfies ReviewState[]);
const commitment = program.command('commitment').description('review what people committed to');
commitment
  .command('list')
  .addOption(stateOption())
  .action((options: { state?: ReviewState }) =>
    withDatabase(async ({ database, actor }) => {
      for (const entry of await new RecordReview(database, actor).commitments(options.state)) {
        const facts = `${entry.owner_name ?? 'no owner'}\tdue ${entry.due_on ?? 'not stated'}`;
        print(`${entry.id}\t${entry.review_state}\t${facts}\t${entry.description}\t(${entry.title}, ${isoDay(entry.occurred_at)})`);
      }
    }),
  );
commitment.command('show <id>').action((id: string) =>
  withDatabase(async ({ database, actor }) => {
    const shown = await new RecordReview(database, actor).commitment(id);
    print(`${shown.commitment.description} [${shown.commitment.review_state}]`);
    print(`Owner: ${shown.commitment.owner_name ?? 'not stated'}. Due: ${shown.commitment.due_on ?? 'not stated'}.`);
    for (const entry of shown.evidence) print(`"${entry.quote}" ${entry.speaker ?? 'Unknown'}, ${entry.title}, ${isoDay(entry.occurred_at)}`);
    for (const change of shown.changes) {
      print(`${change.changed_at.toISOString()} ${change.changed_by}: ${change.field} ${change.previous_value ?? '-'} -> ${change.new_value ?? '-'}`);
    }
  }),
);
commitment
  .command('edit <id>')
  .description('correct a commitment; "none" clears an owner or a date')
  .option('--description <text>')
  .option('--owner <name>')
  .option('--due <date>', 'YYYY-MM-DD', (value: string) => (value === 'none' ? value : calendarDay(value)))
  .action((id: string, options: { description?: string; owner?: string; due?: string }) =>
    withDatabase(async ({ database, actor }) => {
      const orNull = (value: string) => (value === 'none' ? null : value);
      await new RecordReview(database, actor).editCommitment(id, {
        ...(options.description === undefined ? {} : { description: options.description }),
        ...(options.owner === undefined ? {} : { owner: orNull(options.owner) }),
        ...(options.due === undefined ? {} : { dueOn: orNull(options.due) }),
      });
      print('Saved');
    }),
  );
const decision = program.command('decision').description('review what was decided');
decision
  .command('list')
  .addOption(stateOption())
  .action((options: { state?: ReviewState }) =>
    withDatabase(async ({ database, actor }) => {
      for (const entry of await new RecordReview(database, actor).decisions(options.state)) {
        print(`${entry.id}\t${entry.review_state}\t${entry.statement}\t(${entry.title}, ${isoDay(entry.occurred_at)})`);
      }
    }),
  );
for (const [verb, state] of [
  ['confirm', 'confirmed'],
  ['reject', 'rejected'],
] as const) {
  commitment.command(`${verb} <id>`).action((id: string) =>
    withDatabase(async ({ database, actor }) => {
      await new RecordReview(database, actor).reviewCommitment(id, state);
      print('Saved');
    }),
  );
  decision.command(`${verb} <id>`).action((id: string) =>
    withDatabase(async ({ database, actor }) => {
      await new RecordReview(database, actor).reviewDecision(id, state);
      print('Saved');
    }),
  );
}

program
  .command('retention')
  .description('remove expired text now; the server also does this every hour')
  .action(() =>
    withDatabase(async ({ database, actor }) => {
      const removed = await new Retention(database, new AuditTrail(database)).run(actor);
      print(`Expired ${removed.sources} sources; removed participant names from ${removed.meetings} meetings`);
    }),
  );

program
  .command('audit')
  .description('recent operator and participant actions')
  .option('--limit <count>', 'how many to show', wholeNumber, 50)
  .action((options: { limit: number }) =>
    withDatabase(async ({ database }) => {
      for (const entry of await new AuditTrail(database).recent(options.limit)) {
        print(`${entry.occurred_at.toISOString()}\t${entry.actor}\t${entry.action}\t${entry.subject}\t${JSON.stringify(entry.detail)}`);
      }
    }),
  );

try {
  await program.parseAsync();
} catch (error) {
  const isExpected =
    error instanceof OperatorError ||
    error instanceof SourceError ||
    error instanceof InvalidEnvironmentError || error instanceof InvalidMeetingUrlError;
  if (isExpected) process.stderr.write(`${error.message}\n`);
  // Connection errors can repeat the database URL, so anything unexpected goes through redaction.
  else createLogger('error', configuredSecrets()).error({ error }, 'The command failed');
  process.exitCode = 1;
}

function configuredSecrets(): string[] {
  try {
    return secretValues(loadEnvironment());
  } catch {
    return [];
  }
}
