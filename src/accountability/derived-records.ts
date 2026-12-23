import { type RawBuilder, sql } from 'kysely';
import type { Queryable } from '../database/database.js';
import { containsQuote } from './evidence.js';

/**
 * What happens to a commitment or decision when the text behind it goes. A record stays while any
 * source supports it, belongs to a source that does, and keeps only what the remaining text says.
 */

interface RecordKind {
  record: 'commitment' | 'decision';
  evidence: 'commitment_evidence' | 'decision_evidence';
  key: 'commitment_id' | 'decision_id';
}
const KINDS: RecordKind[] = [
  { record: 'commitment', evidence: 'commitment_evidence', key: 'commitment_id' },
  { record: 'decision', evidence: 'decision_evidence', key: 'decision_id' },
];

const supportedBy = (kind: RecordKind, passages: RawBuilder<unknown>) =>
  sql`id in (select ${sql.ref(kind.key)} from ${sql.table(kind.evidence)} where passage_id in (${passages}))`;

/** Call once all evidence from a source is stored, for the existing records it repeats: their own source may no longer support them. */
export async function settleRepeated(connection: Queryable, record: RecordKind['record'], ids: string[]): Promise<void> {
  for (const kind of KINDS) if (kind.record === record) await settle(connection, kind, ids);
}

/** Call before a source, or its text, is removed. Records nothing else supports are left to the caller. */
export async function detachSource(connection: Queryable, sourceId: string, reason: 'deleted' | 'expired'): Promise<void> {
  const passages = sql`select id from passage where source_id = ${sourceId}`;
  for (const kind of KINDS) {
    const affected = await lockRecords(connection, kind, sql`${supportedBy(kind, passages)} or source_id = ${sourceId}`);
    await sql`delete from ${sql.table(kind.evidence)} where passage_id in (${passages})`.execute(connection);
    await settle(connection, kind, affected, { sourceId, reason });
  }
}

/**
 * Call after a passage was corrected. A record whose last quote is gone disappears if nobody had
 * confirmed it, and otherwise returns to the operator as a proposal.
 */
export async function detachCorrectedPassage(connection: Queryable, passageId: string, body: string, actor: string): Promise<void> {
  for (const kind of KINDS) {
    const affected = await lockRecords(connection, kind, supportedBy(kind, sql`${passageId}::uuid`));
    const { rows } = await sql<{ id: string; quote: string; dueWords: string | null }>`
      select ${sql.ref(kind.key)} as id, quote, ${kind.record === 'commitment' ? sql`due_words` : sql`null`} as "dueWords"
      from ${sql.table(kind.evidence)} where passage_id = ${passageId}
    `.execute(connection);
    const unsupported = rows.filter((row) => !containsQuote(body, row.quote)).map((row) => row.id);
    if (unsupported.length > 0) {
      await sql`
        delete from ${sql.table(kind.evidence)} where passage_id = ${passageId} and ${sql.ref(kind.key)} = any(${unsupported}::uuid[])
      `.execute(connection);
    }
    const undated = rows.filter((row) => row.dueWords !== null && !containsQuote(body, row.dueWords)).map((row) => row.id);
    if (undated.length > 0) {
      await sql`
        update commitment_evidence set due_on = null, due_words = null
        where passage_id = ${passageId} and commitment_id = any(${undated}::uuid[])
      `.execute(connection);
    }
    await settle(connection, kind, affected);
    await withdrawUnsupported(connection, kind, unsupported, actor);
  }
}

/**
 * Locks the records a change affects. Another source being read at this moment may be adding
 * evidence to one of them; after this, its evidence is either visible here or refused there.
 */
async function lockRecords(connection: Queryable, kind: RecordKind, condition: RawBuilder<unknown>): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    select id from ${sql.table(kind.record)} where ${condition}
    order by id for update
  `.execute(connection);
  return rows.map((row) => row.id);
}

/**
 * Gives a record to a source that supports it when its own no longer does, and drops a date nobody
 * states any more. A confirmed record outlives the text of its own source, so it stays there after
 * expiry: otherwise deleting a later source that merely repeated it would take it along.
 */
async function settle(connection: Queryable, { record, evidence, key }: RecordKind, ids: string[], leaving?: { sourceId: string; reason: 'deleted' | 'expired' }): Promise<void> {
  if (ids.length === 0) return;
  const deleted = leaving?.reason === 'deleted' ? leaving.sourceId : null;
  const expiring = leaving?.reason === 'expired' ? leaving.sourceId : null;
  await sql`
    update ${sql.table(record)} as record set source_id = passage.source_id
    from ${sql.table(evidence)} as evidence, passage
    where record.id = any(${ids}::uuid[])
      and evidence.${sql.ref(key)} = record.id and passage.id = evidence.passage_id
      and (
        record.review_state <> 'confirmed'
        or record.source_id = ${deleted}::uuid
        or not exists (
          select from source where id = record.source_id and (expired_at is not null or id = ${expiring}::uuid)
        )
      )
      and not exists (
        select from ${sql.table(evidence)} as own, passage as own_passage
        where own.${sql.ref(key)} = record.id and own_passage.id = own.passage_id and own_passage.source_id = record.source_id
      )
  `.execute(connection);
  if (record !== 'commitment') return;
  // A date a person set or confirmed is the organization's own statement and stays.
  await sql`
    update commitment set due_on = null
    where id = any(${ids}::uuid[]) and review_state = 'proposed' and due_on is not null
      and not exists (select from commitment_evidence where commitment_id = commitment.id and due_on = commitment.due_on)
      and not exists (select from commitment_change where commitment_id = commitment.id and field = 'due_on')
  `.execute(connection);
}

async function withdrawUnsupported(connection: Queryable, { record, evidence, key }: RecordKind, ids: string[], actor: string): Promise<void> {
  if (ids.length === 0) return;
  const withoutEvidence = sql`
    id = any(${ids}::uuid[])
    and not exists (select from ${sql.table(evidence)} as evidence where evidence.${sql.ref(key)} = ${sql.table(record)}.id)
  `;
  await sql`delete from ${sql.table(record)} where ${withoutEvidence} and review_state = 'proposed'`.execute(connection);
  const { rows } = await sql<{ id: string }>`
    update ${sql.table(record)} set review_state = 'proposed' where ${withoutEvidence} and review_state = 'confirmed'
      and not exists (select from source where id = ${sql.table(record)}.source_id and expired_at is not null)
    returning id
  `.execute(connection);
  if (record !== 'commitment' || rows.length === 0) return;
  await connection
    .insertInto('commitment_change')
    .values(
      rows.map(({ id }) => ({
        commitment_id: id,
        changed_by: actor,
        field: 'review_state',
        previous_value: 'confirmed',
        new_value: 'proposed',
      })),
    )
    .execute();
}
