import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { createHash } from 'node:crypto';
import { detachCorrectedPassage, detachSource } from '../accountability/derived-records.js';
import { raiseAccessVersion } from '../authorization/access-version.js';
import { Database, type Queryable } from '../database/database.js';
import type { SourceKind } from '../database/schema.js';
import { AuditTrail } from '../observability/audit-trail.js';
import { parseDocument } from './document-text.js';

export const LARGEST_IMPORT_BYTES = 2 * 1024 * 1024;
const PASSAGES_PER_INSERT = 500;

export class SourceError extends Error {}

export interface NewSource {
  kind: SourceKind;
  title: string;
  /** Where it came from, such as a file name. */
  origin: string;
  occurredAt: Date;
  scopeIds: string[];
  text: string;
}

/** Everything that adds, corrects or removes evidence, together with what was derived from it. */
@Injectable()
export class SourceLibrary {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditTrail,
  ) {}

  async import(source: NewSource, actor: string): Promise<{ id: string; passages: number }> {
    if (source.scopeIds.length === 0) throw new SourceError('A source needs at least one scope, or no meeting could use it');
    if (Buffer.byteLength(source.text) > LARGEST_IMPORT_BYTES) throw new SourceError('The file is larger than 2 MB');
    const passages = parseDocument(source.text, source.kind);
    if (passages.length === 0) throw new SourceError('The file contains no text');
    const contentHash = createHash('sha256').update(source.text).digest();
    return this.database.transaction().execute(async (transaction) => {
      const { retention_days: retentionDays } = await transaction
        .selectFrom('organization')
        .select('retention_days')
        .executeTakeFirstOrThrow();
      if (retentionDays === 0) throw new SourceError('Retention is 0 days, so nothing can be kept. Change it with "setup".');
      const inserted = await transaction
        .insertInto('source')
        .values({
          kind: source.kind,
          title: source.title,
          origin: source.origin,
          occurred_at: source.occurredAt,
          content_hash: contentHash,
          extraction_state: source.kind === 'document' ? 'not_applicable' : 'pending',
        })
        .onConflict((conflict) => conflict.column('content_hash').where('expired_at', 'is', null).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted === undefined) throw new SourceError('This exact text was already imported. Delete that source first to change it.');
      await transaction
        .insertInto('source_scope')
        .values([...new Set(source.scopeIds)].map((scopeId) => ({ source_id: inserted.id, scope_id: scopeId })))
        .execute();
      for (let start = 0; start < passages.length; start += PASSAGES_PER_INSERT) {
        await transaction
          .insertInto('passage')
          .values(
            passages.slice(start, start + PASSAGES_PER_INSERT).map((passage, index) => ({
              source_id: inserted.id,
              position: start + index + 1,
              speaker: passage.speaker,
              body: passage.body,
              search: searchable(passage.body),
            })),
          )
          .execute();
      }
      await this.audit.record(
        { actor, action: 'source.imported', subject: inserted.id, detail: { kind: source.kind, passages: passages.length } },
        transaction,
      );
      return { id: inserted.id, passages: passages.length };
    });
  }

  list(limit: number) {
    return this.database
      .selectFrom('source')
      .select((expression) => [
        'id',
        'kind',
        'title',
        'occurred_at',
        'expired_at',
        'extraction_state',
        expression
          .selectFrom('source_scope')
          .innerJoin('scope', 'scope.id', 'source_scope.scope_id')
          .select(sql<string | null>`string_agg(scope.slug, ', ' order by scope.slug)`.as('scopes'))
          .whereRef('source_scope.source_id', '=', 'source.id')
          .as('scopes'),
      ])
      .orderBy('occurred_at', 'desc')
      .limit(limit)
      .execute();
  }

  passages(sourceId: string) {
    return this.database
      .selectFrom('passage')
      .select(['id', 'speaker', 'body', 'corrected_at'])
      .where('source_id', '=', sourceId)
      .orderBy('position')
      .execute();
  }

  /** Removes the source, its text, and every record nothing else supports, confirmed or not. */
  async remove(sourceId: string, actor: string): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      await lockSource(transaction, sourceId);
      await detachSource(transaction, sourceId, 'deleted');
      await transaction.deleteFrom('source').where('id', '=', sourceId).execute();
      await raiseAccessVersion(transaction);
      await this.audit.record({ actor, action: 'source.deleted', subject: sourceId }, transaction);
    });
  }

  /**
   * Fixes what a passage says. A record whose quote is no longer there loses that evidence: an
   * unreviewed one disappears, and a reviewed one returns to the operator as a proposal.
   */
  async correct(passageId: string, body: string, actor: string): Promise<void> {
    if (body.trim() === '') throw new SourceError('A correction needs text. To remove a passage\'s source, delete the source.');
    await this.database.transaction().execute(async (transaction) => {
      const passage = await transaction.selectFrom('passage').select('source_id').where('id', '=', passageId).executeTakeFirst();
      if (passage === undefined) throw new SourceError('No passage with that ID');
      await lockSource(transaction, passage.source_id);
      await transaction
        .updateTable('passage')
        .set({ body: body.trim(), search: searchable(body.trim()), corrected_at: new Date() })
        .where('id', '=', passageId)
        .execute();
      await detachCorrectedPassage(transaction, passageId, body, actor);
      await transaction
        .updateTable('source')
        .set({ extraction_state: 'pending', extraction_attempts: 0 })
        .where('id', '=', passage.source_id)
        .where('extraction_state', 'in', ['done', 'failed'])
        .execute();
      await raiseAccessVersion(transaction);
      await this.audit.record({ actor, action: 'passage.corrected', subject: passageId }, transaction);
    });
  }

  /** Tries again after repeated failures, for example once a provider outage is over. */
  async retryExtraction(sourceId: string, actor: string): Promise<void> {
    const updated = await this.database
      .updateTable('source')
      .set({ extraction_state: 'pending', extraction_attempts: 0 })
      .where('id', '=', sourceId)
      .where('extraction_state', '=', 'failed')
      .executeTakeFirst();
    if (updated.numUpdatedRows === 0n) throw new SourceError('That source has no failed extraction');
    await this.audit.record({ actor, action: 'source.extraction_retried', subject: sourceId });
  }
}

const searchable = (body: string) => sql<string>`to_tsvector((select search_language from organization), ${body})`;

/** Weak enough that another transaction can still point a shared record at this source, which prevents deadlocks. */
async function lockSource(connection: Queryable, sourceId: string): Promise<void> {
  const source = await connection.selectFrom('source').select('id').where('id', '=', sourceId).forNoKeyUpdate().executeTakeFirst();
  if (source === undefined) throw new SourceError('No source with that ID');
}
