import { expect, it } from 'vitest';
import { OCCURRENCE_STATES } from '../database/schema.js';
import { type LifecycleEvent, nextState } from './lifecycle.js';

const EVENTS: LifecycleEvent[] = ['join_started', 'waiting_for_admission', 'admitted', 'degraded', 'recovered', 'leave_started', 'ended', 'failed'];

it('follows the ordinary path from request to end', () => {
  const path: LifecycleEvent[] = ['join_started', 'waiting_for_admission', 'admitted', 'degraded', 'recovered', 'leave_started', 'ended'];
  let state = nextState('requested', path[0]!);
  const visited = [state];
  for (const event of path.slice(1)) {
    state = nextState(state!, event);
    visited.push(state);
  }
  expect(visited).toEqual(['joining', 'awaiting_admission', 'active', 'degraded', 'active', 'leaving', 'ended']);
});

it('ignores a late event instead of moving backwards', () => {
  expect(nextState('active', 'waiting_for_admission')).toBeUndefined();
  expect(nextState('active', 'join_started')).toBeUndefined();
  expect(nextState('leaving', 'admitted')).toBeUndefined();
});

it('never leaves a finished state', () => {
  for (const event of EVENTS) {
    expect(nextState('ended', event)).toBeUndefined();
    expect(nextState('failed', event)).toBeUndefined();
  }
});

it('can always be ended from any unfinished state', () => {
  for (const state of OCCURRENCE_STATES.filter((name) => name !== 'ended' && name !== 'failed')) {
    expect(nextState(state, 'ended')).toBe('ended');
  }
});
