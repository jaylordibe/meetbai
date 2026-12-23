import type { OccurrenceState } from '../database/schema.js';
import type { TransportStatus } from '../transport/meeting-transport.js';

export type LifecycleEvent =
  | 'join_started'
  | 'waiting_for_admission'
  | 'admitted'
  | 'degraded'
  | 'recovered'
  | 'leave_started'
  | 'ended'
  | 'failed';

export const EVENT_FOR_STATUS: Record<TransportStatus, LifecycleEvent> = {
  joining: 'join_started',
  awaiting_admission: 'waiting_for_admission',
  active: 'admitted',
  ended: 'ended',
  failed: 'failed',
};

const TRANSITIONS: Record<OccurrenceState, Partial<Record<LifecycleEvent, OccurrenceState>>> = {
  requested: { join_started: 'joining', ended: 'ended', failed: 'failed' },
  joining: {
    waiting_for_admission: 'awaiting_admission',
    admitted: 'active',
    leave_started: 'leaving',
    ended: 'ended',
    failed: 'failed',
  },
  awaiting_admission: { admitted: 'active', leave_started: 'leaving', ended: 'ended', failed: 'failed' },
  active: { degraded: 'degraded', leave_started: 'leaving', ended: 'ended', failed: 'failed' },
  degraded: { recovered: 'active', leave_started: 'leaving', ended: 'ended', failed: 'failed' },
  leaving: { ended: 'ended', failed: 'failed' },
  ended: {},
  failed: {},
};

/**
 * Returns the next state, or undefined when the event does not apply. Providers repeat and
 * reorder events, so a late one is ignored here instead of moving the meeting backwards.
 */
export function nextState(state: OccurrenceState, event: LifecycleEvent): OccurrenceState | undefined {
  return TRANSITIONS[state][event];
}

export function isFinished(state: OccurrenceState): boolean {
  return state === 'ended' || state === 'failed';
}

export function isInRoom(state: OccurrenceState): boolean {
  return state === 'active' || state === 'degraded';
}
