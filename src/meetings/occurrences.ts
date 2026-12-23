import { Injectable } from '@nestjs/common';
import type { Selectable } from 'kysely';
import pg from 'pg';
import { Database, type Queryable } from '../database/database.js';
import type { OccurrenceState, Schema } from '../database/schema.js';
import { isFinished, type LifecycleEvent, nextState } from './lifecycle.js';
import { MeetingSignals } from './meeting-signals.js';

export type Occurrence = Selectable<Schema['meeting_occurrence']>;

const FINISHED: OccurrenceState[] = ['ended', 'failed'];
const UNIQUE_VIOLATION = '23505';

@Injectable()
export class Occurrences {
  constructor(
    private readonly database: Database,
    private readonly signals: MeetingSignals,
  ) {}

  /** Asking twice for the same room returns the occurrence that is already live there. */
  async request(seriesSlug: string, transport: string): Promise<{ occurrence: Occurrence; created: boolean }> {
    const series = await this.database
      .selectFrom('meeting_series')
      .select(['id', 'conference_url'])
      .where('slug', '=', seriesSlug)
      .executeTakeFirst();
    if (series === undefined) throw new Error(`No meeting series named "${seriesSlug}"`);
    try {
      const occurrence = await this.database
        .insertInto('meeting_occurrence')
        .values({ series_id: series.id, conference_url: series.conference_url, transport, state: 'requested' })
        .returningAll()
        .executeTakeFirstOrThrow();
      return { occurrence, created: true };
    } catch (error) {
      if (!(error instanceof pg.DatabaseError) || error.code !== UNIQUE_VIOLATION) throw error;
      const occurrence = await this.database
        .selectFrom('meeting_occurrence')
        .selectAll()
        .where('conference_url', '=', series.conference_url)
        .where('state', 'not in', FINISHED)
        .executeTakeFirst();
      if (occurrence === undefined) return this.request(seriesSlug, transport);
      return { occurrence, created: false };
    }
  }

  find(occurrenceId: string): Promise<Occurrence | undefined> {
    return this.database
      .selectFrom('meeting_occurrence')
      .selectAll()
      .where('id', '=', occurrenceId)
      .executeTakeFirst();
  }

  live(transport: string): Promise<Occurrence[]> {
    return this.database
      .selectFrom('meeting_occurrence')
      .selectAll()
      .where('transport', '=', transport)
      .where('state', 'not in', FINISHED)
      .orderBy('requested_at')
      .execute();
  }

  /** Meetings of another mode have no process to end them, and would block their room for good. */
  async endAbandoned(ownTransport: string, requestedBefore: Date): Promise<void> {
    const abandoned = await this.database
      .selectFrom('meeting_occurrence')
      .select('id')
      .where('transport', '!=', ownTransport)
      .where('state', 'not in', FINISHED)
      .where('requested_at', '<', requestedBefore)
      .execute();
    for (const { id } of abandoned) await this.apply(id, 'ended', 'abandoned');
  }

  /** Applies an event if it is legal from the current state. Returns whether anything changed. */
  async apply(occurrenceId: string, event: LifecycleEvent, reason: string | null = null): Promise<boolean> {
    const changed = await this.applyWithin(this.database, occurrenceId, event, reason);
    if (changed) this.signals.emit('stateChanged', occurrenceId);
    return changed;
  }

  /** For callers that hold a transaction; they emit the signal after committing. */
  async applyWithin(
    connection: Queryable,
    occurrenceId: string,
    event: LifecycleEvent,
    reason: string | null,
  ): Promise<boolean> {
    for (;;) {
      const current = await connection
        .selectFrom('meeting_occurrence')
        .select(['state', 'active_at'])
        .where('id', '=', occurrenceId)
        .executeTakeFirst();
      const state = current === undefined ? undefined : nextState(current.state, event);
      if (current === undefined || state === undefined) return false;
      const now = new Date();
      const update = await connection
        .updateTable('meeting_occurrence')
        .set({
          state,
          state_reason: reason,
          state_changed_at: now,
          ...(state === 'active' && current.active_at === null ? { active_at: now } : {}),
          ...(isFinished(state) ? { ended_at: now } : {}),
        })
        .where('id', '=', occurrenceId)
        .where('state', '=', current.state)
        .executeTakeFirst();
      if (update.numUpdatedRows === 1n) return true;
    }
  }

  async requestStop(occurrenceId: string): Promise<boolean> {
    const update = await this.database
      .updateTable('meeting_occurrence')
      .set({ stop_requested_at: new Date() })
      .where('id', '=', occurrenceId)
      .where('state', 'not in', FINISHED)
      .executeTakeFirst();
    return update.numUpdatedRows === 1n;
  }
}
