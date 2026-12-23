import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { type RawBuilder, sql } from 'kysely';
import type { Logger } from 'pino';
import { Database, type Queryable } from '../database/database.js';
import { LOGGER } from '../observability/logger.js';
import { settleRepeated } from './derived-records.js';
import { containsQuote, sameMeaning, simplifyText } from './evidence.js';
import { type FoundCommitment, type FoundRecords, RecordExtractor } from './record-extractor.js';

const TICK_MILLISECONDS = 5_000;
const MAX_ATTEMPTS = 5;
const FIRST_RETRY_MILLISECONDS = 60_000;
const EXCERPT_CHARACTERS = 24_000;
const EXCERPT_OVERLAP = 3;
/** The last words of a meeting may still be on their way to storage when it ends. */
const SETTLE_MILLISECONDS = 10_000;
const LONGEST_TEXT = 500;
const LATEST_DUE_YEARS = 5;

interface StoredPassage {
  id: string;
  speaker: string | null;
  body: string;
}

/** Turns finished transcripts into proposed records, one source at a time. */
@Injectable()
export class ExtractionWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly retryAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private work: Promise<void> = Promise.resolve();
  private stopping = false;

  constructor(
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly database: Database,
    private readonly extractor: RecordExtractor,
  ) {}

  onApplicationBootstrap(): void {
    this.schedule();
  }

  /** An unfinished extraction stays pending and is repeated after the restart. */
  onModuleDestroy(): void {
    this.stopping = true;
    clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.work = this.runOnce()
        .catch((error: unknown) => this.logger.error({ error }, 'Extraction could not run; retrying'))
        .finally(() => this.schedule());
    }, TICK_MILLISECONDS);
  }

  async runOnce(now = Date.now()): Promise<void> {
    await this.releaseFinishedMeetings(now);
    const waiting = [...this.retryAt].filter(([, at]) => at > now).map(([id]) => id);
    const source = await this.database
      .selectFrom('source')
      .select(['id', 'title', 'occurred_at'])
      .where('extraction_state', '=', 'pending')
      .where('expired_at', 'is', null)
      .$if(waiting.length > 0, (query) => query.where('id', 'not in', waiting))
      .orderBy('ingested_at')
      .executeTakeFirst();
    if (source === undefined) return;
    try {
      const passages = await this.passagesOf(this.database, source.id);
      const found: { records: FoundRecords; passages: StoredPassage[] }[] = [];
      for (const excerpt of excerptsOf(passages)) {
        const records = await this.extractor.extract({
          title: source.title,
          date: source.occurred_at.toISOString().slice(0, 10),
          passages: excerpt.map((passage, index) => ({ number: index + 1, speaker: passage.speaker, text: passage.body })),
        });
        found.push({ records, passages: excerpt });
      }
      await this.store(source.id, source.occurred_at, found);
      this.retryAt.delete(source.id);
    } catch (error) {
      await this.recordFailure(source.id, now, error);
    }
  }

  private async releaseFinishedMeetings(now: number): Promise<void> {
    await this.database
      .updateTable('source')
      .set({ extraction_state: 'pending' })
      .where('extraction_state', '=', 'waiting')
      .where('occurrence_id', 'in', (expression) =>
        expression.selectFrom('meeting_occurrence').select('id').where('ended_at', '<', new Date(now - SETTLE_MILLISECONDS)).where('objected_at', 'is', null),
      )
      .execute();
  }

  private async recordFailure(sourceId: string, now: number, error: unknown): Promise<void> {
    const source = await this.database
      .updateTable('source')
      .set((expression) => ({ extraction_attempts: expression('extraction_attempts', '+', 1) }))
      .where('id', '=', sourceId)
      .returning('extraction_attempts')
      .executeTakeFirst();
    const attempts = source?.extraction_attempts ?? MAX_ATTEMPTS;
    this.logger.warn({ error, sourceId, attempts }, 'A transcript could not be searched for commitments');
    if (attempts >= MAX_ATTEMPTS) {
      this.retryAt.delete(sourceId);
      await this.database.updateTable('source').set({ extraction_state: 'failed' }).where('id', '=', sourceId).execute();
    } else {
      this.retryAt.set(sourceId, now + FIRST_RETRY_MILLISECONDS * 2 ** (attempts - 1));
    }
  }

  private passagesOf(connection: Queryable, sourceId: string): Promise<StoredPassage[]> {
    return connection
      .selectFrom('passage')
      .select(['id', 'speaker', 'body'])
      .where('source_id', '=', sourceId)
      .orderBy('position')
      .execute();
  }

  private async store(sourceId: string, occurredAt: Date, found: { records: FoundRecords; passages: StoredPassage[] }[]): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const source = await transaction
        .selectFrom('source')
        .select('id')
        .where('id', '=', sourceId)
        .where('expired_at', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      // Deleted, objected to, or expired while the model was reading.
      if (source === undefined) return;
      const current = new Map((await this.passagesOf(transaction, sourceId)).map((passage) => [passage.id, passage]));
      const read = found.flatMap(({ passages }) => passages);
      // Corrected while the model was reading: the source stays pending and is read again.
      if (read.some((passage) => current.get(passage.id)?.body !== passage.body)) return;
      const commitments = await comparableCommitments(transaction, sourceId);
      const decisions = await comparableDecisions(transaction, sourceId);
      const repeated = { commitments: new Set<string>(), decisions: new Set<string>() };
      for (const { records, passages } of found) {
        const evidenceFor = (record: { passage: number; quote: string }) => {
          const passage = current.get(passages[record.passage - 1]?.id ?? '');
          return passage !== undefined && containsQuote(passage.body, record.quote) ? passage : undefined;
        };
        for (const commitment of records.commitments) {
          const passage = evidenceFor(commitment);
          if (passage === undefined) continue;
          const existingId = await storeCommitment(transaction, sourceId, occurredAt, commitment, passage, commitments);
          if (existingId !== undefined) repeated.commitments.add(existingId);
        }
        for (const decision of records.decisions) {
          const passage = evidenceFor(decision);
          const statement = decision.statement.trim().slice(0, LONGEST_TEXT);
          if (passage === undefined || statement === '') continue;
          const existing = decisions.find((candidate) => sameMeaning(candidate.statement, statement));
          const id =
            existing?.id ??
            (await transaction.insertInto('decision').values({ source_id: sourceId, statement }).returning('id').executeTakeFirstOrThrow()).id;
          if (existing === undefined) decisions.push({ id, statement });
          else repeated.decisions.add(id);
          await transaction
            .insertInto('decision_evidence')
            .values({ decision_id: id, passage_id: passage.id, quote: decision.quote })
            .onConflict((conflict) => conflict.doNothing())
            .execute();
        }
      }
      await settleRepeated(transaction, 'commitment', [...repeated.commitments]);
      await settleRepeated(transaction, 'decision', [...repeated.decisions]);
      await transaction.updateTable('source').set({ extraction_state: 'done' }).where('id', '=', sourceId).execute();
    });
  }
}

/** Returns the existing commitment this one repeats, if any. */
async function storeCommitment(
  connection: Queryable,
  sourceId: string,
  occurredAt: Date,
  found: FoundCommitment,
  passage: StoredPassage,
  candidates: ComparableCommitment[],
): Promise<string | undefined> {
  const description = found.description.trim().slice(0, LONGEST_TEXT);
  if (description === '') return undefined;
  const owner = establishedOwner(found.owner, passage);
  const dueOn = establishedDate(found, passage, occurredAt);
  const existing = candidates.find(
    (candidate) =>
      sameMeaning(candidate.description, description) &&
      simplifyText(candidate.owner ?? '') === simplifyText(owner ?? '') &&
      // A different date is new information, so it becomes its own proposal instead of an overwrite.
      (dueOn === null || candidate.dueOn === dueOn),
  );
  const id =
    existing?.id ??
    (
      await connection
        .insertInto('commitment')
        .values({ source_id: sourceId, description, owner_name: owner, due_on: dueOn })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  if (existing === undefined) candidates.push({ id, description, owner, dueOn });
  await connection
    .insertInto('commitment_evidence')
    .values({
      commitment_id: id,
      passage_id: passage.id,
      quote: found.quote,
      due_on: dueOn,
      due_words: dueOn === null ? null : found.dueWords,
    })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
  return existing?.id;
}

/** An owner must be the speaker or be named in the words themselves. */
function establishedOwner(owner: string | null, passage: StoredPassage): string | null {
  if (owner === null || owner.trim() === '') return null;
  const isSpeaker = passage.speaker !== null && simplifyText(passage.speaker) === simplifyText(owner);
  return isSpeaker || containsQuote(passage.body, owner) ? owner.trim().slice(0, 100) : null;
}

function establishedDate(found: FoundCommitment, passage: StoredPassage, occurredAt: Date): string | null {
  const { dueOn, dueWords } = found;
  if (dueOn === null || dueWords === null || !containsQuote(passage.body, dueWords)) return null;
  const date = new Date(`${dueOn}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dueOn) return null;
  const years = (date.getTime() - occurredAt.getTime()) / (365 * 86_400_000);
  return Math.abs(years) <= LATEST_DUE_YEARS ? dueOn : null;
}

interface ComparableCommitment {
  id: string;
  description: string;
  owner: string | null;
  dueOn: string | null;
}

/**
 * Records a new finding may repeat. Only sources with exactly the same scopes are compared: linking
 * across scopes would let one team's evidence appear under another team's record. A rejection holds
 * for the text it was made on; the same promise in a later meeting is proposed again.
 */
const isComparable = (table: 'commitment' | 'decision', sourceId: string) => {
  const scopesOf = (id: RawBuilder<unknown>) =>
    sql`array(select scope_id from source_scope where source_scope.source_id = ${id} order by scope_id)`;
  return sql<boolean>`(
    source_id = ${sourceId}
    or (review_state <> 'rejected' and ${scopesOf(sql.ref(`${table}.source_id`))} = ${scopesOf(sql`${sourceId}::uuid`)})
  )`;
};

/** Locked, so a review, correction or deletion under way is finished first and its outcome is what gets compared. */
async function comparableCommitments(connection: Queryable, sourceId: string): Promise<ComparableCommitment[]> {
  const found = await connection
    .selectFrom('commitment')
    .select(['id', 'description', 'owner_name as owner', 'due_on as dueOn', 'created_at'])
    .where(isComparable('commitment', sourceId))
    .orderBy('id')
    .forUpdate()
    .execute();
  return found.sort(byAge);
}

async function comparableDecisions(connection: Queryable, sourceId: string): Promise<{ id: string; statement: string }[]> {
  const found = await connection
    .selectFrom('decision')
    .select(['id', 'statement', 'created_at'])
    .where(isComparable('decision', sourceId))
    .orderBy('id')
    .forUpdate()
    .execute();
  return found.sort(byAge);
}

const byAge = (first: { created_at: Date }, second: { created_at: Date }) => first.created_at.getTime() - second.created_at.getTime();

/** Long meetings are read in overlapping parts, so a promise at a boundary is seen whole. */
function excerptsOf(passages: StoredPassage[]): StoredPassage[][] {
  const excerpts: StoredPassage[][] = [];
  let current: StoredPassage[] = [];
  let characters = 0;
  for (const passage of passages) {
    if (current.length > EXCERPT_OVERLAP && characters + passage.body.length > EXCERPT_CHARACTERS) {
      excerpts.push(current);
      current = current.slice(-EXCERPT_OVERLAP);
      characters = current.reduce((total, entry) => total + entry.body.length, 0);
    }
    current.push(passage);
    characters += passage.body.length;
  }
  if (current.length > 0) excerpts.push(current);
  return excerpts;
}
