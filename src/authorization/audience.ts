import { Injectable } from '@nestjs/common';
import { Database } from '../database/database.js';
import { normalizeDisplayName } from './display-name.js';

export type AudienceDecision =
  | { cleared: true }
  | { cleared: false; reason: 'unlisted_participant'; names: string[] }
  | { cleared: false; reason: 'participants_unknown' };

/** Decides whether what the agent says aloud may reach the people currently in the room. */
@Injectable()
export class AudiencePolicy {
  constructor(private readonly database: Database) {}

  async evaluate(occurrenceId: string): Promise<AudienceDecision> {
    const occurrence = await this.database
      .selectFrom('meeting_occurrence')
      .innerJoin('meeting_series', 'meeting_series.id', 'meeting_occurrence.series_id')
      .select(['meeting_series.id as series_id', 'audience_rule'])
      .where('meeting_occurrence.id', '=', occurrenceId)
      .executeTakeFirstOrThrow();
    if (occurrence.audience_rule === 'host_admitted') return { cleared: true };

    const [present, expected, admitted, organization] = await Promise.all([
      this.database
        .selectFrom('occurrence_participant')
        .select('display_name')
        .where('occurrence_id', '=', occurrenceId)
        .where('present', '=', true)
        .execute(),
      this.database
        .selectFrom('series_expected_participant')
        .select('normalized_name')
        .where('series_id', '=', occurrence.series_id)
        .execute(),
      this.database
        .selectFrom('occurrence_admitted_name')
        .select('normalized_name')
        .where('occurrence_id', '=', occurrenceId)
        .execute(),
      this.database.selectFrom('organization').select('agent_name').executeTakeFirstOrThrow(),
    ]);

    const listed = new Set([...expected, ...admitted].map((entry) => entry.normalized_name));
    const agentName = normalizeDisplayName(agentDisplayName(organization.agent_name));
    let agentSeen = false;
    const others = present.filter((participant) => {
      // Only one participant can be the agent itself; a second with the same name is a stranger.
      if (agentSeen || normalizeDisplayName(participant.display_name) !== agentName) return true;
      agentSeen = true;
      return false;
    });
    if (others.length === 0) return { cleared: false, reason: 'participants_unknown' };
    const names = others
      .map((participant) => participant.display_name)
      .filter((name) => !listed.has(normalizeDisplayName(name)));
    return names.length === 0 ? { cleared: true } : { cleared: false, reason: 'unlisted_participant', names };
  }
}

/** The name shown in the meeting always says what the participant is. */
export function agentDisplayName(agentName: string): string {
  return `${agentName} (AI)`;
}
