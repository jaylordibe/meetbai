import { Injectable } from '@nestjs/common';
import { Database } from '../database/database.js';
import type { TransportStatus } from '../transport/meeting-transport.js';
import { EVENT_FOR_STATUS, isFinished } from './lifecycle.js';
import { MeetingSignals } from './meeting-signals.js';
import { Occurrences } from './occurrences.js';

export interface TransportParticipant {
  id: string;
  displayName: string;
}

export type TransportEvent = { occurrenceId: string; transportMeetingId: string; at: Date } & (
  | { type: 'status'; status: TransportStatus; reason: string | null }
  | { type: 'presence'; participant: TransportParticipant; present: boolean }
  | { type: 'speech'; participant: TransportParticipant; speaking: boolean }
  | { type: 'chat'; participant: TransportParticipant; text: string }
);

/** Applies provider events. Safe under repetition, reordering and events for unknown meetings. */
@Injectable()
export class TransportEvents {
  constructor(
    private readonly database: Database,
    private readonly occurrences: Occurrences,
    private readonly signals: MeetingSignals,
  ) {}

  /** `messageId` is remembered in the same transaction as the effect, so a retry applies exactly once. */
  async receive(messageId: string, event: TransportEvent): Promise<void> {
    const change = await this.database.transaction().execute(async (transaction) => {
      const message = await transaction
        .insertInto('received_message')
        .values({ message_id: messageId })
        .onConflict((conflict) => conflict.column('message_id').doNothing())
        .returning('message_id')
        .executeTakeFirst();
      if (message === undefined) return undefined;

      const occurrence = await transaction
        .selectFrom('meeting_occurrence')
        .select(['state', 'transport_meeting_id'])
        .where('id', '=', event.occurrenceId)
        .forUpdate()
        .executeTakeFirst();
      if (occurrence === undefined) return undefined;
      // Someone may object while the agent is leaving, and the message can arrive after the end.
      if (isFinished(occurrence.state)) {
        const isFromThisAgent = occurrence.transport_meeting_id === event.transportMeetingId;
        return event.type === 'chat' && isFromThisAgent ? ('chat' as const) : undefined;
      }
      if (occurrence.transport_meeting_id === null) {
        // The provider can report on a join before our own join call has returned.
        await transaction
          .updateTable('meeting_occurrence')
          .set({ transport_meeting_id: event.transportMeetingId })
          .where('id', '=', event.occurrenceId)
          .execute();
      } else if (occurrence.transport_meeting_id !== event.transportMeetingId) {
        return undefined;
      }

      switch (event.type) {
        case 'status': {
          const lifecycleEvent = EVENT_FOR_STATUS[event.status];
          const changed = await this.occurrences.applyWithin(
            transaction,
            event.occurrenceId,
            lifecycleEvent,
            event.reason,
          );
          return changed ? ('stateChanged' as const) : undefined;
        }
        case 'presence':
          await transaction
            .insertInto('occurrence_participant')
            .values({
              occurrence_id: event.occurrenceId,
              transport_participant_id: event.participant.id,
              display_name: event.participant.displayName,
              present: event.present,
              last_event_at: event.at,
            })
            .onConflict((conflict) =>
              conflict
                .columns(['occurrence_id', 'transport_participant_id'])
                .doUpdateSet({
                  display_name: event.participant.displayName,
                  present: event.present,
                  last_event_at: event.at,
                })
                .where('occurrence_participant.last_event_at', '<=', event.at),
            )
            .execute();
          return 'participantsChanged' as const;
        case 'speech':
          return 'speech' as const;
        case 'chat':
          return 'chat' as const;
      }
    });

    if (change === 'speech' && event.type === 'speech') {
      this.signals.emit('speech', {
        occurrenceId: event.occurrenceId,
        participantId: event.participant.id,
        displayName: event.participant.displayName,
        speaking: event.speaking,
        at: event.at,
      });
    } else if (change === 'chat' && event.type === 'chat') {
      this.signals.emit('chat', event.occurrenceId, event.participant.displayName, event.text);
    } else if (change === 'stateChanged' || change === 'participantsChanged') {
      this.signals.emit(change, event.occurrenceId);
    }
  }
}
