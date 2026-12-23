import { normalizeDisplayName } from '../authorization/display-name.js';
import type { Database } from '../database/database.js';
import { isFinished } from '../meetings/lifecycle.js';
import { MeetingSignals } from '../meetings/meeting-signals.js';
import { Occurrences } from '../meetings/occurrences.js';
import { AuditTrail } from '../observability/audit-trail.js';
import { OperatorError, seriesId } from './organization.js';
import { requireId } from './review.js';

/** Meetings run in the terminal by `simulate`. No server owns them. */
export const CONSOLE_TRANSPORT = 'console';

/** Writes intentions for the running server to act on, and reads what it has recorded. */
export class MeetingControl {
  private readonly audit: AuditTrail;
  private readonly occurrences: Occurrences;

  constructor(
    private readonly database: Database,
    private readonly actor: string,
  ) {
    this.audit = new AuditTrail(database);
    this.occurrences = new Occurrences(database, new MeetingSignals());
  }

  async start(seriesSlug: string, transport: string): Promise<{ id: string; created: boolean }> {
    const organization = await this.database.selectFrom('organization').select('installation_id').executeTakeFirst();
    if (organization === undefined) throw new OperatorError('Nothing is configured yet. Run "meetbai setup" first.');
    await seriesId(this.database, seriesSlug);
    const { occurrence, created } = await this.occurrences.request(seriesSlug, transport);
    if (created) await this.audit.record({ actor: this.actor, action: 'meeting.requested', subject: occurrence.id });
    return { id: occurrence.id, created };
  }

  async stop(occurrenceId: string): Promise<void> {
    const occurrence = await this.require(occurrenceId);
    if (isFinished(occurrence.state)) throw new OperatorError(`That meeting has already ${occurrence.state}`);
    await this.occurrences.requestStop(occurrenceId);
    if (occurrence.transport === CONSOLE_TRANSPORT) await this.occurrences.apply(occurrenceId, 'ended', 'requested');
    await this.audit.record({ actor: this.actor, action: 'meeting.stop_requested', subject: occurrenceId });
  }

  /** Lets one unlisted person hear organizational memory, in this meeting only. */
  async admit(occurrenceId: string, displayName: string): Promise<void> {
    await this.require(occurrenceId);
    await this.database
      .insertInto('occurrence_admitted_name')
      .values({ occurrence_id: occurrenceId, normalized_name: normalizeDisplayName(displayName) })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    await this.audit.record({ actor: this.actor, action: 'meeting.participant_admitted', subject: occurrenceId });
  }

  list(limit: number) {
    return this.database
      .selectFrom('meeting_occurrence')
      .innerJoin('meeting_series', 'meeting_series.id', 'meeting_occurrence.series_id')
      .select(['meeting_occurrence.id', 'slug', 'state', 'state_reason', 'requested_at', 'ended_at'])
      .orderBy('requested_at', 'desc')
      .limit(limit)
      .execute();
  }

  async show(occurrenceId: string) {
    const occurrence = await this.require(occurrenceId);
    const [participants, transcript] = await Promise.all([
      this.database
        .selectFrom('occurrence_participant')
        .select(['display_name', 'present'])
        .where('occurrence_id', '=', occurrenceId)
        .orderBy('display_name')
        .execute(),
      this.database
        .selectFrom('passage')
        .innerJoin('source', 'source.id', 'passage.source_id')
        .select(['passage.id', 'speaker', 'spoken_at', 'body'])
        .where('source.occurrence_id', '=', occurrenceId)
        .orderBy('position')
        .execute(),
    ]);
    return { occurrence, participants, transcript };
  }

  private async require(occurrenceId: string) {
    const occurrence = await this.occurrences.find(requireId(occurrenceId));
    if (occurrence === undefined) throw new OperatorError('No meeting with that ID');
    return occurrence;
  }
}
