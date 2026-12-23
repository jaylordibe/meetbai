import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { detachSource } from '../accountability/derived-records.js';
import { raiseAccessVersion } from '../authorization/access-version.js';
import { Database } from '../database/database.js';
import { AuditTrail } from '../observability/audit-trail.js';

export interface RecordedTurn {
  speaker: string | null;
  text: string;
  spokenAt: Date;
}

/**
 * The stored text of one meeting. Only what people said is kept: the agent's own answers are left
 * out, so a model's statement can never come back later as evidence.
 */
@Injectable()
export class MeetingTranscript {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditTrail,
  ) {}

  /** Stores nothing when the operator chose not to keep transcripts or someone here objected. */
  async record(occurrenceId: string, turn: RecordedTurn): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const occurrence = await transaction
        .selectFrom('meeting_occurrence')
        .innerJoin('meeting_series', 'meeting_series.id', 'meeting_occurrence.series_id')
        .innerJoin('organization', (join) => join.onTrue())
        .select(['series_id', 'objected_at', 'requested_at', 'meeting_series.name', 'retention_days', 'announced_retention_days'])
        .where('meeting_occurrence.id', '=', occurrenceId)
        // Serializes with an objection, so no turn can be stored after the transcript was deleted.
        .forUpdate('meeting_occurrence')
        .executeTakeFirstOrThrow();
      // A meeting that was told nothing is kept stays that way, whatever the setting is now.
      if (occurrence.retention_days === 0 || occurrence.announced_retention_days === 0 || occurrence.objected_at !== null) return;

      const existing = await transaction
        .selectFrom('source')
        .select('id')
        .where('occurrence_id', '=', occurrenceId)
        .executeTakeFirst();
      const sourceId =
        existing?.id ??
        (
          await transaction
            .insertInto('source')
            .values({
              kind: 'meeting_transcript',
              title: occurrence.name,
              origin: `meeting:${occurrenceId}`,
              occurred_at: occurrence.requested_at,
              occurrence_id: occurrenceId,
              extraction_state: 'waiting',
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
      if (existing === undefined) {
        // The scopes in force now belong to the transcript, even if the series changes later.
        await transaction
          .insertInto('source_scope')
          .columns(['source_id', 'scope_id'])
          .expression((expression) =>
            expression
              .selectFrom('series_scope')
              .select([sql<string>`${sourceId}::uuid`.as('source_id'), 'scope_id'])
              .where('series_id', '=', occurrence.series_id),
          )
          .execute();
      }
      await transaction
        .insertInto('passage')
        .values({
          source_id: sourceId,
          position: sql<number>`(select coalesce(max(position), 0) + 1 from passage where source_id = ${sourceId})`,
          speaker: turn.speaker,
          spoken_at: turn.spokenAt,
          body: turn.text,
          search: sql<string>`to_tsvector((select search_language from organization), ${turn.text})`,
        })
        .execute();
    });
  }

  /** The latest turns, oldest first, for rebuilding a conversation after a restart. */
  async recent(occurrenceId: string, limit: number): Promise<RecordedTurn[]> {
    const passages = await this.database
      .selectFrom('passage')
      .innerJoin('source', 'source.id', 'passage.source_id')
      .select(['speaker', 'body', 'spoken_at'])
      .where('source.occurrence_id', '=', occurrenceId)
      .orderBy('position', 'desc')
      .limit(limit)
      .execute();
    return passages.reverse().map((passage) => ({
      speaker: passage.speaker,
      text: passage.body,
      spokenAt: passage.spoken_at ?? new Date(0),
    }));
  }

  /**
   * Someone objected: refuse to store more, then delete everything stored from this meeting. The
   * objection is committed first, so a failed deletion can be completed later instead of forgotten.
   */
  async forget(occurrenceId: string): Promise<void> {
    await this.database
      .updateTable('meeting_occurrence')
      .set({ objected_at: new Date() })
      .where('id', '=', occurrenceId)
      .where('objected_at', 'is', null)
      .execute();
    await this.database.transaction().execute(async (transaction) => {
      const source = await transaction.selectFrom('source').select('id').where('occurrence_id', '=', occurrenceId).forNoKeyUpdate().executeTakeFirst();
      if (source !== undefined) {
        // Someone may object after the meeting was already searched for commitments.
        await detachSource(transaction, source.id, 'deleted');
        await transaction.deleteFrom('source').where('id', '=', source.id).execute();
      }
      await raiseAccessVersion(transaction);
      await this.audit.record(
        { actor: 'participant', action: 'transcript.deleted_on_objection', subject: occurrenceId },
        transaction,
      );
    });
  }
}
