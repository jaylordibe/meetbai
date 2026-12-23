import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { type Expression, sql } from 'kysely';
import type { Logger } from 'pino';
import { detachSource } from '../accountability/derived-records.js';
import { raiseAccessVersion } from '../authorization/access-version.js';
import { Database } from '../database/database.js';
import { AuditTrail } from '../observability/audit-trail.js';
import { LOGGER } from '../observability/logger.js';
import { MeetingTranscript } from './meeting-transcript.js';

const RUN_EVERY_MILLISECONDS = 60 * 60_000;
const FIRST_RUN_MILLISECONDS = 10_000;

/** Applies the retention period the operator chose, counted from when text was stored. */
@Injectable()
export class Retention {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditTrail,
  ) {}

  /**
   * Removes expired text and every record nobody confirmed. A confirmed record stays, with the title
   * and date of its source but without the quoted words.
   */
  async run(actor: string, now = new Date()): Promise<{ sources: number; meetings: number }> {
    const organization = await this.database.selectFrom('organization').select('retention_days').executeTakeFirst();
    if (organization === undefined) return { sources: 0, meetings: 0 };
    await this.finishObjections();
    const expired = await this.database
      .selectFrom('source')
      .leftJoin('meeting_occurrence', 'meeting_occurrence.id', 'source.occurrence_id')
      .select('source.id')
      .where('expired_at', 'is', null)
      .where('ingested_at', '<=', oldestKept(now, organization.retention_days))
      // A meeting still running keeps its text until it ends.
      .where('extraction_state', '!=', 'waiting')
      .execute();
    for (const { id } of expired) await this.expire(id, now, actor);
    return { sources: expired.length, meetings: await this.forgetParticipants(oldestKept(now, organization.retention_days)) };
  }

  /** Someone objected, but the transcript could not be deleted at the time. */
  private async finishObjections(): Promise<void> {
    const left = await this.database
      .selectFrom('source')
      .innerJoin('meeting_occurrence', 'meeting_occurrence.id', 'source.occurrence_id')
      .select('meeting_occurrence.id')
      .where('objected_at', 'is not', null)
      .execute();
    for (const { id } of left) await new MeetingTranscript(this.database, this.audit).forget(id);
  }

  private async expire(sourceId: string, now: Date, actor: string): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const source = await transaction.selectFrom('source').select('id').where('id', '=', sourceId).forNoKeyUpdate().executeTakeFirst();
      if (source === undefined) return;
      await detachSource(transaction, sourceId, 'expired');
      await transaction.deleteFrom('passage').where('source_id', '=', sourceId).execute();
      for (const table of ['commitment', 'decision'] as const) {
        await transaction.deleteFrom(table).where('source_id', '=', sourceId).where('review_state', '!=', 'confirmed').execute();
      }
      await transaction
        .updateTable('source')
        .set({ expired_at: now, extraction_state: 'not_applicable' })
        .where('id', '=', sourceId)
        .execute();
      await raiseAccessVersion(transaction);
      await this.audit.record({ actor, action: 'source.expired', subject: sourceId }, transaction);
    });
  }

  /** Who attended is personal data too, so names go when the text does. */
  private async forgetParticipants(oldest: Expression<Date>): Promise<number> {
    const ended = this.database.selectFrom('meeting_occurrence').select('id').where('ended_at', '<=', oldest);
    const removed = await this.database
      .deleteFrom('occurrence_participant')
      .where('occurrence_id', 'in', ended)
      .returning('occurrence_id')
      .execute();
    await this.database.deleteFrom('occurrence_admitted_name').where('occurrence_id', 'in', ended).execute();
    return new Set(removed.map((row) => row.occurrence_id)).size;
  }
}

/** A meeting is held to the period its participants were told, or to the current one if that is shorter. */
function oldestKept(now: Date, retentionDays: number) {
  return sql<Date>`${now}::timestamptz - make_interval(days => least(${retentionDays}::integer, meeting_occurrence.announced_retention_days))`;
}

/** Runs retention in the server without anyone having to remember it. */
@Injectable()
export class RetentionSchedule implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly retention: Retention,
  ) {}

  onApplicationBootstrap(): void {
    this.schedule(FIRST_RUN_MILLISECONDS);
  }

  onModuleDestroy(): void {
    clearTimeout(this.timer);
  }

  private schedule(milliseconds: number): void {
    this.timer = setTimeout(() => {
      void this.retention
        .run('system:retention')
        .catch((error: unknown) => this.logger.error({ error }, 'Expired text could not be removed; retrying'));
      this.schedule(RUN_EVERY_MILLISECONDS);
    }, milliseconds);
  }
}
