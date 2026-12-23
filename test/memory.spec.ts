import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountabilityRecords } from '../src/accountability/records.js';
import { ExtractionWorker } from '../src/accountability/extraction-worker.js';
import { type FoundRecords, RecordExtractor, type TranscriptExcerpt } from '../src/accountability/record-extractor.js';
import { AudiencePolicy } from '../src/authorization/audience.js';
import { currentAccessVersion } from '../src/authorization/access-version.js';
import type { ToolSet } from '../src/conversation/tool-set.js';
import { MeetingTranscript } from '../src/knowledge/meeting-transcript.js';
import { MemoryTools } from '../src/knowledge/memory-tools.js';
import { Retention } from '../src/knowledge/retention.js';
import { SourceLibrary } from '../src/knowledge/source-library.js';
import { MeetingSignals } from '../src/meetings/meeting-signals.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { AuditTrail } from '../src/observability/audit-trail.js';
import { RecordReview } from '../src/operations/review.js';
import { Fixture } from './support/database.js';

class ScriptedExtractor extends RecordExtractor {
  readonly excerpts: TranscriptExcerpt[] = [];
  answer: (excerpt: TranscriptExcerpt) => Partial<FoundRecords> | Promise<Partial<FoundRecords>> = () => ({});
  async extract(excerpt: TranscriptExcerpt) {
    this.excerpts.push(excerpt);
    return { commitments: [], decisions: [], ...(await this.answer(excerpt)) };
  }
}

const silent = pino({ level: 'silent' });
let fixture: Fixture;
let extractor: ScriptedExtractor;
let worker: ExtractionWorker;
let library: SourceLibrary;
let product: string;
let finance: string;

beforeEach(async () => {
  ({ fixture } = await Fixture.create());
  extractor = new ScriptedExtractor();
  worker = new ExtractionWorker(silent, fixture.database, extractor);
  library = new SourceLibrary(fixture.database, new AuditTrail(fixture.database));
  [product, finance] = [await fixture.scope('product'), await fixture.scope('finance')];
});
afterEach(() => fixture.database.destroy());

interface Result {
  results?: Record<string, unknown>[];
  error?: string;
}

async function meeting(slug: string, scopes: string[], audienceRule: 'host_admitted' | 'name_list' = 'host_admitted') {
  const seriesId = await fixture.series({ slug, scopes, audienceRule, expected: ['Dana'] });
  const { occurrence } = await new Occurrences(fixture.database, new MeetingSignals()).request(slug, 'simulated');
  const records = new AccountabilityRecords(fixture.database);
  const tools: ToolSet = new MemoryTools(silent, fixture.database, records, new AudiencePolicy(fixture.database)).forMeeting(
    occurrence.id,
    seriesId,
  );
  const ask = async (name: string, input: unknown) => {
    const outcome = await tools.run(name, typeof input === 'string' ? input : JSON.stringify(input));
    return { ...(JSON.parse(outcome.output) as Result), references: outcome.references };
  };
  return { ask, occurrenceId: occurrence.id };
}

const promise = (overrides: Partial<FoundRecords['commitments'][number]> = {}) => ({
  description: 'Send the pricing draft',
  owner: 'Dana',
  dueOn: null,
  dueWords: null,
  passage: 1,
  quote: 'I will send the pricing draft',
  ...overrides,
});

describe('searching', () => {
  it('finds a passage by an ordinary question, with its source and surroundings', async () => {
    await fixture.import('Weekly sync', [product], 'Lee: And pricing?\nDana: Pricing changes in April.\nLee: Fine.');
    const { ask } = await meeting('weekly', [product]);
    const answer = await ask('search_history', { query: 'What was said about when pricing changes?' });
    expect(answer.results?.[0]).toMatchObject({
      source: 'Weekly sync',
      date: '2026-03-02',
      speaker: 'Dana',
      basis: 'said in a meeting',
      before: 'Lee: And pricing?',
      after: 'Lee: Fine.',
    });
    expect(answer.references).toEqual(['Weekly sync, 2026-03-02']);
  });

  it('returns nothing from a scope the meeting lacks, from any tool', async () => {
    extractor.answer = () => ({ commitments: [promise()], decisions: [{ statement: 'Use tiers', passage: 1, quote: 'pricing draft' }] });
    await fixture.import('Finance', [finance], 'Dana: I will send the pricing draft.');
    await fixture.import('Joint', [finance, product], 'Dana: I will send the pricing draft, jointly.');
    await worker.runOnce();
    await worker.runOnce();
    const outsider = await meeting('weekly', [product]);
    const insider = await meeting('board', [product, finance]);
    for (const [tool, input] of [['search_history', { query: 'pricing' }], ['list_commitments', {}], ['list_decisions', {}]] as const) {
      expect(await outsider.ask(tool, input)).toEqual({ results: [], references: [] });
      expect((await insider.ask(tool, input)).results?.length).toBeGreaterThan(0);
    }
  });

  it('looks nothing up while the audience is not authorized', async () => {
    await fixture.import('Weekly sync', [product], 'Dana: Pricing changes in April.');
    const { ask, occurrenceId } = await meeting('weekly', [product], 'name_list');
    expect(await ask('search_history', { query: 'pricing' })).toMatchObject({ error: 'audience_not_authorized' });
    await fixture.present(occurrenceId, 'Dana');
    expect((await ask('search_history', { query: 'pricing' })).results).toHaveLength(1);
    await fixture.present(occurrenceId, 'Stranger');
    expect(await ask('search_history', { query: 'pricing' })).toMatchObject({ error: 'audience_not_authorized' });
  });

  it('refuses arguments it does not define, including attempts to choose a scope', async () => {
    const { ask } = await meeting('weekly', [product]);
    for (const input of ['{bad', '[]', { query: '' }, { query: 'x', scope: 'finance' }, { query: 'x', from: 'yesterday' }]) {
      expect(await ask('search_history', input)).toEqual({ error: 'invalid_arguments', references: [] });
    }
    expect(await ask('delete_everything', {})).toMatchObject({ error: 'unknown_tool' });
    expect((await ask('search_history', { query: `'; drop table passage; -- & | ! :*` })).error).toBeUndefined();
    expect((await ask('search_history', { query: 'the of and' })).results).toEqual([]);
  });

  it('narrows by date', async () => {
    await fixture.import('March', [product], 'Dana: Pricing in March.', 'meeting_transcript', '2026-03-02');
    await fixture.import('May', [product], 'Dana: Pricing in May.', 'meeting_transcript', '2026-05-02');
    const { ask } = await meeting('weekly', [product]);
    const answer = await ask('search_history', { query: 'pricing', from: '2026-03-01', to: '2026-03-02' });
    expect(answer.results?.map((result) => result['source'])).toEqual(['March']);
  });
});

describe('extraction', () => {
  const stored = () => fixture.database.selectFrom('commitment').selectAll().orderBy('created_at').execute();

  it('keeps only what the text supports, and only as a proposal', async () => {
    extractor.answer = () => ({
      commitments: [
        promise({ dueOn: '2026-03-06', dueWords: 'by Friday' }),
        promise({ description: 'Never said', quote: 'I will resign' }),
        promise({ description: 'Wrong passage', passage: 99 }),
        promise({ description: 'Call the client', quote: 'call the client', owner: 'Morgan', dueOn: '2026-03-09', dueWords: 'next Monday' }),
      ],
    });
    await fixture.import('Weekly sync', [product], 'Dana: I will send the pricing draft by Friday, then call the client.');
    await worker.runOnce();
    expect(await stored()).toMatchObject([
      { description: 'Send the pricing draft', owner_name: 'Dana', due_on: '2026-03-06', review_state: 'proposed' },
      { description: 'Call the client', owner_name: null, due_on: null, review_state: 'proposed' },
    ]);
  });

  it('links a repeat as further evidence, but keeps a changed date as new information', async () => {
    await fixture.import('First', [product], 'Dana: I will send the pricing draft by 2026-03-06.');
    await fixture.import('Second', [product], 'Dana: As I said, I will send the pricing draft.');
    await fixture.import('Third', [product], 'Dana: I will send the pricing draft by 2026-04-01 instead.');
    extractor.answer = ({ title }) => {
      const due = { First: '2026-03-06', Third: '2026-04-01' }[title] ?? null;
      return { commitments: [promise({ dueOn: due, dueWords: due })] };
    };
    for (let source = 0; source < 3; source += 1) await worker.runOnce();
    expect((await stored()).map((commitment) => commitment.due_on)).toEqual(['2026-03-06', '2026-04-01']);
    expect(await fixture.database.selectFrom('commitment_evidence').selectAll().execute()).toHaveLength(3);
  });

  it('reads a source again when it was corrected while being read', async () => {
    const id = await fixture.import('Weekly sync', [product], 'Dana: I will send the prizing draft.');
    extractor.answer = async () => {
      const [passage] = await library.passages(id);
      await library.correct(passage?.id ?? '', 'I will send the pricing draft.', 'operator:test');
      return {};
    };
    await worker.runOnce();
    extractor.answer = () => ({ commitments: [promise()] });
    await worker.runOnce();
    expect(extractor.excerpts).toHaveLength(2);
    expect(await stored()).toHaveLength(1);
  });

  it('never links across different scopes', async () => {
    extractor.answer = () => ({ commitments: [promise()] });
    await fixture.import('Finance', [finance], 'Dana: I will send the pricing draft.');
    await fixture.import('Product', [product], 'Dana: I will send the pricing draft today.');
    await worker.runOnce();
    await worker.runOnce();
    expect(await stored()).toHaveLength(2);
  });

  it('waits between failures, gives up, and can be started again', async () => {
    extractor.answer = () => Promise.reject(new Error('provider down'));
    const id = await fixture.import('Weekly sync', [product], 'Dana: I will send the pricing draft.');
    const start = Date.now();
    await worker.runOnce(start);
    await worker.runOnce(start + 1_000);
    expect(extractor.excerpts).toHaveLength(1);
    for (let hour = 1; hour <= 10; hour += 1) await worker.runOnce(start + hour * 3_600_000);
    expect(extractor.excerpts).toHaveLength(5);
    extractor.answer = () => ({ commitments: [promise()] });
    await library.retryExtraction(id, 'operator:test');
    await worker.runOnce();
    expect(await stored()).toHaveLength(1);
  });

  it('stores nothing when the source is deleted while it is being read', async () => {
    const id = await fixture.import('Weekly sync', [product], 'Dana: I will send the pricing draft.');
    extractor.answer = async () => {
      await library.remove(id, 'operator:test');
      return { commitments: [promise()] };
    };
    await worker.runOnce();
    expect(await stored()).toEqual([]);
  });

  it('reads all of a long meeting in bounded parts', async () => {
    const lines = Array.from({ length: 200 }, (_, index) => `Dana: Line ${index} ${'word '.repeat(60)}`);
    await fixture.import('Long', [product], lines.join('\n'));
    await worker.runOnce();
    expect(extractor.excerpts.length).toBeGreaterThan(1);
    for (let index = 0; index < 200; index += 1) {
      expect(extractor.excerpts.some((excerpt) => excerpt.passages.some((passage) => passage.text.startsWith(`Line ${index} `)))).toBe(true);
    }
  });
});

describe('review, correction and removal', () => {
  const review = () => new RecordReview(fixture.database, 'operator:test');
  const commit = async (title: string, text = 'Dana: I will send the pricing draft.') => {
    extractor.answer = () => ({ commitments: [promise()] });
    const id = await fixture.import(title, [product], text);
    await worker.runOnce();
    return id;
  };
  const only = async () => {
    const [commitment, ...others] = await review().commitments();
    expect(others).toEqual([]);
    return commitment;
  };

  it('records who confirmed or changed what, and hides what was rejected', async () => {
    await commit('Weekly sync');
    const id = (await only())?.id ?? '';
    await review().editCommitment(id, { dueOn: '2026-03-20' });
    await review().reviewCommitment(id, 'confirmed');
    const { ask } = await meeting('weekly', [product]);
    expect((await ask('list_commitments', { owner: 'dana', topic: 'draft pricing' })).results).toMatchObject([
      { owner: 'Dana', due: '2026-03-20', status: 'confirmed' },
    ]);
    expect((await review().commitment(id)).changes).toMatchObject([
      { field: 'due_on', previous_value: null, new_value: '2026-03-20', changed_by: 'operator:test' },
      { field: 'review_state', previous_value: 'proposed', new_value: 'confirmed' },
    ]);
    const version = await currentAccessVersion(fixture.database);
    await review().reviewCommitment(id, 'rejected');
    expect((await ask('list_commitments', {})).results).toEqual([]);
    expect(await currentAccessVersion(fixture.database)).not.toBe(version);
  });

  it('does not propose a rejected record again from the same text', async () => {
    const source = await commit('Weekly sync');
    await review().reviewCommitment((await only())?.id ?? '', 'rejected');
    await fixture.database.updateTable('source').set({ extraction_state: 'pending' }).where('id', '=', source).execute();
    await worker.runOnce();
    expect((await only())?.review_state).toBe('rejected');
  });

  it('withdraws a record when a correction removes the words behind it', async () => {
    const source = await commit('Weekly sync');
    const [passage] = await library.passages(source);
    extractor.answer = () => ({});
    await library.correct(passage?.id ?? '', 'I will not send anything.', 'operator:test');
    expect(await review().commitments()).toEqual([]);
    const { ask } = await meeting('weekly', [product]);
    expect((await ask('search_history', { query: 'pricing' })).results).toEqual([]);
  });

  it('returns a confirmed record to the operator when its evidence is corrected away', async () => {
    const source = await commit('Weekly sync');
    await review().reviewCommitment((await only())?.id ?? '', 'confirmed');
    const [passage] = await library.passages(source);
    await library.correct(passage?.id ?? '', 'Someone else will.', 'operator:test');
    expect((await only())?.review_state).toBe('proposed');
  });

  it('deletes everything derived from a source, except what another source also supports', async () => {
    const first = await commit('First');
    const second = await commit('Second', 'Dana: Again, I will send the pricing draft.');
    await library.remove(first, 'operator:test');
    expect(await only()).toMatchObject({ title: 'Second' });
    await library.remove(second, 'operator:test');
    for (const table of ['source', 'passage', 'commitment', 'commitment_evidence'] as const) {
      expect(await fixture.database.selectFrom(table).selectAll().execute()).toEqual([]);
    }
    expect(JSON.stringify(await fixture.database.selectFrom('audit_event').selectAll().execute())).not.toContain('pricing');
  });

  it.each(['deleted', 'expired', 'corrected'])('drops a due date with the only text that stated it, when that is %s', async (way) => {
    extractor.answer = ({ title }) => ({ commitments: [promise(title === 'First' ? { dueOn: '2026-03-06', dueWords: 'by Friday' } : {})] });
    const first = await fixture.import('First', [product], 'Dana: I will send the pricing draft by Friday.');
    await fixture.import('Second', [product], 'Dana: Again, I will send the pricing draft.');
    await worker.runOnce();
    await worker.runOnce();
    expect(await only()).toMatchObject({ title: 'First', due_on: '2026-03-06' });
    if (way === 'deleted') await library.remove(first, 'operator:test');
    if (way === 'corrected') await library.correct((await library.passages(first))[0]?.id ?? '', 'I will send the pricing draft soon.', 'operator:test');
    if (way === 'expired') {
      await fixture.database.updateTable('source').set({ ingested_at: new Date(0) }).where('id', '=', first).execute();
      await new Retention(fixture.database, new AuditTrail(fixture.database)).run('operator:test');
    }
    expect(await only()).toMatchObject({ title: way === 'corrected' ? 'First' : 'Second', due_on: null });
  });

  it('keeps a confirmed record that only a later source still supports', async () => {
    const first = await commit('First');
    await review().reviewCommitment((await only())?.id ?? '', 'confirmed');
    await fixture.database.updateTable('source').set({ ingested_at: new Date(0) }).where('id', '=', first).execute();
    await new Retention(fixture.database, new AuditTrail(fixture.database)).run('operator:test');
    expect(await only()).toMatchObject({ title: 'First', review_state: 'confirmed' });
    const second = await commit('Second', 'Dana: Again, I will send the pricing draft.');
    expect(await only()).toMatchObject({ title: 'First', review_state: 'confirmed' });
    await library.remove(first, 'operator:test');
    expect(await only()).toMatchObject({ title: 'Second', review_state: 'confirmed' });
    await library.remove(second, 'operator:test');
    expect(await review().commitments()).toEqual([]);
  });

  it.each(['deleted', 'corrected'])('keeps a confirmed record whose text expired when a later repeat is %s', async (way) => {
    const first = await commit('First');
    // The repeat is stored once before the first text expires, and once after.
    const second = await commit('Second', 'Dana: Again, I will send the pricing draft.');
    await review().reviewCommitment((await only())?.id ?? '', 'confirmed');
    await fixture.database.updateTable('source').set({ ingested_at: new Date(0) }).where('id', '=', first).execute();
    await new Retention(fixture.database, new AuditTrail(fixture.database)).run('operator:test');
    const third = await commit('Third', 'Dana: Once more, I will send the pricing draft.');
    extractor.answer = () => ({});
    for (const source of [second, third]) {
      if (way === 'deleted') await library.remove(source, 'operator:test');
      else await library.correct((await library.passages(source))[0]?.id ?? '', 'Something else.', 'operator:test');
    }
    expect(await only()).toMatchObject({ title: 'First', review_state: 'confirmed' });
  });

  it('keeps a due date that a repeat states only the second time', async () => {
    extractor.answer = () => ({ commitments: [promise({ dueOn: '2026-03-06', dueWords: 'by Friday' })] });
    const first = await fixture.import('First', [product], 'Dana: I will send the pricing draft by Friday.');
    await worker.runOnce();
    await review().reviewCommitment((await only())?.id ?? '', 'confirmed');
    extractor.answer = () => ({});
    await library.correct((await library.passages(first))[0]?.id ?? '', 'Something else.', 'operator:test');
    await worker.runOnce();
    extractor.answer = () => ({ commitments: [promise(), promise({ passage: 2, dueOn: '2026-03-06', dueWords: 'by Friday' })] });
    await fixture.import('Second', [product], 'Dana: I will send the pricing draft.\nDana: I will send the pricing draft by Friday.');
    await worker.runOnce();
    expect(await only()).toMatchObject({ title: 'Second', due_on: '2026-03-06' });
  });

  it('can delete a transcript on objection while it is being corrected', async () => {
    const { occurrenceId } = await meeting('weekly', [product]);
    const transcript = new MeetingTranscript(fixture.database, new AuditTrail(fixture.database));
    await transcript.record(occurrenceId, { speaker: 'Dana', text: 'I will send the pricing draft.', spokenAt: new Date() });
    await new Occurrences(fixture.database, new MeetingSignals()).apply(occurrenceId, 'ended');
    extractor.answer = () => ({ commitments: [promise()] });
    await worker.runOnce(Date.now() + 60_000);
    const { id: passageId } = await fixture.database.selectFrom('passage').select('id').executeTakeFirstOrThrow();
    let changes: Promise<unknown> = Promise.resolve();
    await fixture.database.transaction().execute(async (transaction) => {
      await transaction.selectFrom('commitment').select('id').forUpdate().execute();
      const objection = transcript.forget(occurrenceId);
      await new Promise((resolve) => setTimeout(resolve, 150));
      changes = Promise.allSettled([objection, library.correct(passageId, 'I will send it.', 'operator:test')]);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    const [objection, correction] = (await changes) as PromiseSettledResult<void>[];
    expect(objection?.status).toBe('fulfilled');
    // The passage is gone by then, which is the answer the operator should get.
    expect(String((correction as PromiseRejectedResult).reason)).toContain('No source with that ID');
    expect(await review().commitments()).toEqual([]);
  });

  it('keeps a record that lost its first quote and was then repeated elsewhere', async () => {
    const first = await commit('First');
    await review().reviewCommitment((await only())?.id ?? '', 'confirmed');
    extractor.answer = () => ({});
    await library.correct((await library.passages(first))[0]?.id ?? '', 'Something else.', 'operator:test');
    await worker.runOnce();
    await commit('Second', 'Dana: Again, I will send the pricing draft.');
    await library.remove(first, 'operator:test');
    expect(await only()).toMatchObject({ title: 'Second', review_state: 'proposed' });
  });

  it('compares with the outcome of a rejection that is under way', async () => {
    await commit('First');
    const id = (await only())?.id ?? '';
    await fixture.import('Second', [product], 'Dana: Again, I will send the pricing draft.');
    let reading: Promise<unknown> = Promise.resolve();
    await fixture.database.transaction().execute(async (transaction) => {
      await transaction.updateTable('commitment').set({ review_state: 'rejected' }).where('id', '=', id).execute();
      reading = worker.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await reading;
    expect((await review().commitments()).map((entry) => entry.review_state).sort()).toEqual(['proposed', 'rejected']);
  });

  it('can remove one source of a record while another is being corrected', async () => {
    const first = await commit('First');
    const second = await commit('Second', 'Dana: Again, I will send the pricing draft.');
    const passageId = (await library.passages(second))[0]?.id ?? '';
    let changes: Promise<unknown> = Promise.resolve();
    // Both are made to wait for the shared record, each already holding its own source.
    await fixture.database.transaction().execute(async (transaction) => {
      await transaction.selectFrom('commitment').select('id').forUpdate().execute();
      const removal = library.remove(first, 'operator:test');
      await new Promise((resolve) => setTimeout(resolve, 150));
      changes = Promise.all([removal, library.correct(passageId, 'I will send the pricing draft soon.', 'operator:test')]);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    await changes;
    expect(await only()).toMatchObject({ title: 'Second' });
  });

  it('keeps a due date that a person set', async () => {
    const first = await commit('First');
    await commit('Second', 'Dana: Again, I will send the pricing draft.');
    await review().editCommitment((await only())?.id ?? '', { dueOn: '2026-03-20' });
    await library.remove(first, 'operator:test');
    expect(await only()).toMatchObject({ title: 'Second', due_on: '2026-03-20' });
  });

  it('keeps nothing once every supporting text is gone, in whatever order', async () => {
    extractor.answer = () => ({ commitments: [promise()], decisions: [{ statement: 'Use tiers', passage: 1, quote: 'pricing draft' }] });
    const first = await fixture.import('First', [product], 'Dana: I will send the pricing draft.');
    const second = await fixture.import('Second', [product], 'Dana: Again, I will send the pricing draft.');
    await worker.runOnce();
    await worker.runOnce();
    await library.correct((await library.passages(first))[0]?.id ?? '', 'Nothing.', 'operator:test');
    expect(await only()).toMatchObject({ title: 'Second' });
    expect(await review().decisions()).toMatchObject([{ title: 'Second' }]);
    await library.remove(second, 'operator:test');
    expect(await review().commitments()).toEqual([]);
    expect(await review().decisions()).toEqual([]);
  });

  it('keeps a record that another source started to support during a removal', async () => {
    const first = await commit('First');
    const second = await fixture.import('Second', [product], 'Dana: Again, I will send the pricing draft.', 'document');
    const id = (await only())?.id ?? '';
    const [passage] = await library.passages(second);
    let removal: Promise<void> = Promise.resolve();
    await fixture.database.transaction().execute(async (transaction) => {
      await transaction.insertInto('commitment_evidence').values({ commitment_id: id, passage_id: passage?.id ?? '', quote: 'draft' }).execute();
      removal = library.remove(first, 'operator:test');
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await removal;
    expect(await only()).toMatchObject({ title: 'Second' });
  });

  it('returns a confirmed decision to the operator when its words are corrected away', async () => {
    extractor.answer = () => ({ decisions: [{ statement: 'Use tiers', passage: 1, quote: 'use tiers' }] });
    const source = await fixture.import('Weekly sync', [product], 'Dana: We will use tiers.');
    await worker.runOnce();
    await review().reviewDecision((await review().decisions())[0]?.id ?? '', 'confirmed');
    await library.correct((await library.passages(source))[0]?.id ?? '', 'No tiers.', 'operator:test');
    expect(await review().decisions()).toMatchObject([{ review_state: 'proposed' }]);
  });

  it('tells running meetings whenever evidence changes or goes', async () => {
    const source = await commit('Weekly sync');
    let version = await currentAccessVersion(fixture.database);
    const raised = async () => {
      const previous = version;
      version = await currentAccessVersion(fixture.database);
      return version !== previous;
    };
    await library.correct((await library.passages(source))[0]?.id ?? '', 'Something else.', 'operator:test');
    expect(await raised()).toBe(true);
    await new Retention(fixture.database, new AuditTrail(fixture.database)).run('operator:test', new Date(Date.now() + 31 * 86_400_000));
    expect(await raised()).toBe(true);
    await library.remove(source, 'operator:test');
    expect(await raised()).toBe(true);
  });

  it('refuses the same text twice, a source without a scope, and any import at zero retention', async () => {
    await fixture.import('Weekly sync', [product], 'Dana: Hello.');
    await expect(fixture.import('Copy', [product], 'Dana: Hello.')).rejects.toThrow('already imported');
    await expect(fixture.import('Unscoped', [], 'Dana: Hi.')).rejects.toThrow('at least one scope');
    await fixture.database.updateTable('organization').set({ retention_days: 0 }).execute();
    await expect(fixture.import('Other', [product], 'Dana: Hi.')).rejects.toThrow('Retention is 0 days');
  });
});

describe('retention', () => {
  const retention = () => new Retention(fixture.database, new AuditTrail(fixture.database));
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

  it('removes expired text and unconfirmed records, and keeps confirmed ones with their provenance', async () => {
    extractor.answer = () => ({
      commitments: [promise(), promise({ description: 'Call the client', quote: 'call the client' })],
      decisions: [{ statement: 'Call first', passage: 1, quote: 'call the client' }],
    });
    await fixture.import('Weekly sync', [product], 'Dana: I will send the pricing draft and call the client.');
    await worker.runOnce();
    const review = new RecordReview(fixture.database, 'operator:test');
    const draft = (await review.commitments()).find((commitment) => commitment.description.includes('draft'));
    await review.reviewCommitment(draft?.id ?? '', 'confirmed');

    expect(await retention().run('system:retention', inDays(29))).toMatchObject({ sources: 0 });
    expect(await retention().run('system:retention', inDays(31))).toMatchObject({ sources: 1 });
    expect(await review.commitments()).toMatchObject([{ description: 'Send the pricing draft', title: 'Weekly sync' }]);
    expect(await review.decisions()).toEqual([]);
    expect(await fixture.database.selectFrom('passage').selectAll().execute()).toEqual([]);
    expect(await fixture.database.selectFrom('commitment_evidence').selectAll().execute()).toEqual([]);
    expect(await retention().run('system:retention', inDays(32))).toMatchObject({ sources: 0 });
  });

  const transcript = () => new MeetingTranscript(fixture.database, new AuditTrail(fixture.database));
  const turn = { speaker: 'Dana', text: 'Hello', spokenAt: new Date() };
  const passages = () => fixture.database.selectFrom('passage').selectAll().execute();
  const announce = (occurrenceId: string, days: number) =>
    fixture.database.updateTable('meeting_occurrence').set({ announced_retention_days: days }).where('id', '=', occurrenceId).execute();
  const setRetention = (days: number) => fixture.database.updateTable('organization').set({ retention_days: days }).execute();

  it('holds a meeting to the period its participants were told, even if the setting grows', async () => {
    const { occurrenceId } = await meeting('weekly', [product]);
    await fixture.present(occurrenceId, 'Dana');
    await announce(occurrenceId, 30);
    await transcript().record(occurrenceId, turn);
    await new Occurrences(fixture.database, new MeetingSignals()).apply(occurrenceId, 'ended');
    await worker.runOnce(Date.now() + 60_000);
    await setRetention(365);
    expect(await retention().run('system:retention', inDays(29))).toEqual({ sources: 0, meetings: 0 });
    expect(await retention().run('system:retention', inDays(31))).toEqual({ sources: 1, meetings: 1 });
  });

  it('applies a shorter setting to earlier meetings too', async () => {
    const { occurrenceId } = await meeting('weekly', [product]);
    await announce(occurrenceId, 30);
    await transcript().record(occurrenceId, turn);
    await new Occurrences(fixture.database, new MeetingSignals()).apply(occurrenceId, 'ended');
    await worker.runOnce(Date.now() + 60_000);
    await setRetention(7);
    expect(await retention().run('system:retention', inDays(8))).toMatchObject({ sources: 1 });
  });

  it('keeps nothing of a meeting that was told so, even if the setting changes while it runs', async () => {
    const { occurrenceId } = await meeting('weekly', [product]);
    await announce(occurrenceId, 0);
    await transcript().record(occurrenceId, turn);
    expect(await passages()).toEqual([]);
  });

  it('remembers an objection when deleting fails, stores and reads nothing more, and deletes later', async () => {
    const { occurrenceId } = await meeting('weekly', [product]);
    await transcript().record(occurrenceId, turn);
    const failing = new AuditTrail(fixture.database);
    failing.record = () => Promise.reject(new Error('database down'));
    await expect(new MeetingTranscript(fixture.database, failing).forget(occurrenceId)).rejects.toThrow('database down');
    await transcript().record(occurrenceId, turn);
    expect(await passages()).toHaveLength(1);
    await new Occurrences(fixture.database, new MeetingSignals()).apply(occurrenceId, 'ended');
    await worker.runOnce(Date.now() + 60_000);
    expect(extractor.excerpts).toEqual([]);
    await retention().run('system:retention');
    expect(await passages()).toEqual([]);
  });

  it('stores nothing after an objection', async () => {
    const { occurrenceId } = await meeting('weekly', [product]);
    const version = await currentAccessVersion(fixture.database);
    await transcript().forget(occurrenceId);
    await transcript().record(occurrenceId, turn);
    expect(await passages()).toEqual([]);
    expect(await currentAccessVersion(fixture.database)).not.toBe(version);
  });

  it('forgets who attended when the period ends', async () => {
    const { occurrenceId } = await meeting('weekly', [product]);
    await fixture.present(occurrenceId, 'Dana');
    await retention().run('system:retention', inDays(31));
    expect(await fixture.database.selectFrom('occurrence_participant').selectAll().execute()).toHaveLength(1);
    await new Occurrences(fixture.database, new MeetingSignals()).apply(occurrenceId, 'ended');
    expect(await retention().run('system:retention', inDays(31))).toMatchObject({ meetings: 1 });
    expect(await fixture.database.selectFrom('occurrence_participant').selectAll().execute()).toEqual([]);
  });

  it('never writes a live transcript when the operator chose zero days', async () => {
    await fixture.database.updateTable('organization').set({ retention_days: 0 }).execute();
    const { occurrenceId } = await meeting('weekly', [product]);
    const transcript = new MeetingTranscript(fixture.database, new AuditTrail(fixture.database));
    await transcript.record(occurrenceId, { speaker: 'Dana', text: 'Hello', spokenAt: new Date() });
    expect(await fixture.database.selectFrom('passage').selectAll().execute()).toEqual([]);
  });
});
