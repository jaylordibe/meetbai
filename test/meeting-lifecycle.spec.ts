import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Environment, loadEnvironment } from '../src/configuration/environment.js';
import { MeetingOrchestrator } from '../src/meetings/meeting-orchestrator.js';
import { MeetingSignals } from '../src/meetings/meeting-signals.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { type TransportEvent, TransportEvents } from '../src/meetings/transport-events.js';
import {
  type JoinRequest,
  type LiveTransportMeeting,
  MeetingTransport,
  TransportError,
  type TransportStatus,
} from '../src/transport/meeting-transport.js';
import { Fixture } from './support/database.js';

/** A provider the test controls: joins can fail before or after the agent was really created. */
class ControlledTransport extends MeetingTransport {
  readonly name = 'controlled';
  readonly processorName = 'Controlled';
  readonly joins: JoinRequest[] = [];
  readonly left: string[] = [];
  readonly agents = new Map<string, LiveTransportMeeting>();
  failures: { error: TransportError; afterCreating: boolean }[] = [];
  statusOf: TransportStatus = 'joining';
  leaveFailures = 0;
  isUnreachable = false;
  isSlow = false;
  beforeJoining: () => Promise<void> = () => Promise.resolve();

  async join(request: JoinRequest): Promise<string> {
    this.joins.push(request);
    await this.beforeJoining();
    const failure = this.failures.shift();
    const id = `agent-${request.joinKey}`;
    if (failure === undefined || failure.afterCreating) {
      this.agents.set(id, { transportMeetingId: id, occurrenceId: request.occurrenceId });
    }
    if (failure !== undefined) throw failure.error;
    return id;
  }
  leave(id: string): Promise<void> {
    if (this.leaveFailures-- > 0) return Promise.reject(new TransportError('down', false));
    this.left.push(id);
    this.agents.delete(id);
    return Promise.resolve();
  }
  status(): Promise<TransportStatus> {
    if (this.isSlow) return new Promise(() => undefined);
    return Promise.resolve(this.statusOf);
  }
  findLive(): Promise<LiveTransportMeeting[]> {
    if (this.isUnreachable) return Promise.reject(new TransportError('unreachable', false));
    return Promise.resolve([...this.agents.values()]);
  }
  postChat(): Promise<void> {
    return Promise.resolve();
  }
}

let fixture: Fixture;
let transport: ControlledTransport;
let occurrences: Occurrences;
let events: TransportEvents;
let signals: MeetingSignals;
let orchestrator: MeetingOrchestrator;

const createOrchestrator = (overrides: Partial<Environment> = {}) =>
  new MeetingOrchestrator(
    { ...loadEnvironment({ DATABASE_URL: 'postgres://unused' }), ...overrides } as Environment,
    pino({ level: 'silent' }),
    fixture.database,
    occurrences,
    transport,
  );

beforeEach(async () => {
  ({ fixture } = await Fixture.create());
  transport = new ControlledTransport();
  signals = new MeetingSignals();
  occurrences = new Occurrences(fixture.database, signals);
  events = new TransportEvents(fixture.database, occurrences, signals);
  orchestrator = createOrchestrator();
  await fixture.series({ slug: 'weekly' });
});
afterEach(() => fixture.database.destroy());

const request = async () => (await occurrences.request('weekly', 'controlled')).occurrence.id;
const read = async (id: string) => {
  const occurrence = await occurrences.find(id);
  if (occurrence === undefined) throw new Error('missing');
  return occurrence;
};
const tick = async (secondsFromNow = 0) => {
  await orchestrator.tick(new Date(Date.now() + secondsFromNow * 1000));
  await orchestrator.idle();
};
const status = async (id: string, value: TransportStatus, messageId: string = crypto.randomUUID()) =>
  events.receive(messageId, {
    type: 'status',
    occurrenceId: id,
    transportMeetingId: (await read(id)).transport_meeting_id ?? 'agent-early',
    at: new Date(),
    status: value,
    reason: null,
  });

describe('joining', () => {
  it('returns the live occurrence when the same room is requested twice, and a new one afterwards', async () => {
    const [first, second] = await Promise.all([request(), request()]);
    expect(second).toBe(first);
    await occurrences.apply(first, 'ended');
    expect(await request()).not.toBe(first);
  });

  it('retries with the same key, so a lost reply cannot add a second agent', async () => {
    transport.failures = [{ error: new TransportError('timeout', false, 0.01), afterCreating: true }];
    const id = await request();
    await tick();
    expect(transport.joins).toHaveLength(2);
    expect(new Set(transport.joins.map((join) => join.joinKey)).size).toBe(1);
    expect(transport.agents.size).toBe(1);
    expect((await read(id)).transport_meeting_id).toBe([...transport.agents.keys()][0]);
  });

  it('gives up after the configured attempts and removes an agent that got in anyway', async () => {
    orchestrator = createOrchestrator({ MAX_JOIN_ATTEMPTS: 2 });
    transport.failures = [1, 2].map(() => ({ error: new TransportError('timeout', false, 0.01), afterCreating: true }));
    const id = await request();
    await tick();
    expect(await read(id)).toMatchObject({ state: 'failed', state_reason: 'timeout', join_attempts: 2 });
    expect(transport.agents.size).toBe(0);
  });

  it('does not retry a refusal', async () => {
    transport.failures = [{ error: new TransportError('refused', true), afterCreating: false }];
    const id = await request();
    await tick();
    expect(transport.joins).toHaveLength(1);
    expect((await read(id)).state).toBe('failed');
  });

  it('records why a join failed even when leftovers cannot be checked', async () => {
    transport.failures = [{ error: new TransportError('refused', true), afterCreating: false }];
    transport.isUnreachable = true;
    const id = await request();
    await tick();
    expect(await read(id)).toMatchObject({ state: 'failed', state_reason: 'refused' });
  });

  it('uses a new key when the provider would only repeat its error for the old one', async () => {
    transport.failures = [{ error: new TransportError('broken', false, 0.01, true), afterCreating: false }];
    const id = await request();
    await tick();
    expect(new Set(transport.joins.map((join) => join.joinKey)).size).toBe(2);
    expect((await read(id)).join_key).toBe(transport.joins[1]?.joinKey);
  });

  it('does not join a meeting that was asked for too long ago', async () => {
    const id = await request();
    await tick(601);
    expect(await read(id)).toMatchObject({ state: 'failed', state_reason: 'not_started_in_time' });
    expect(transport.joins).toEqual([]);
  });

  it('honours a stop that arrives between attempts', async () => {
    transport.failures = [{ error: new TransportError('timeout', false, 0.3), afterCreating: true }];
    const id = await request();
    await orchestrator.tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await occurrences.requestStop(id);
    await orchestrator.idle();
    expect(transport.joins).toHaveLength(1);
    expect(transport.agents.size).toBe(0);
    expect((await read(id)).state).toBe('ended');
  });

  it('never exceeds the concurrent meeting limit', async () => {
    orchestrator = createOrchestrator({ MAX_CONCURRENT_MEETINGS: 1 });
    await fixture.series({ slug: 'other' });
    await request();
    await occurrences.request('other', 'controlled');
    await tick();
    await tick();
    expect(transport.joins).toHaveLength(1);
  });

  it('stores only a hash of the page token', async () => {
    const id = await request();
    await tick();
    const token = transport.joins[0]?.mediaToken ?? '';
    expect(token.length).toBeGreaterThan(40);
    expect(JSON.stringify(await read(id))).not.toContain(token);
  });
});

describe('restart', () => {
  it('adopts an agent whose identifier was lost with the old process', async () => {
    const id = await request();
    await occurrences.apply(id, 'join_started');
    transport.agents.set('agent-lost', { transportMeetingId: 'agent-lost', occurrenceId: id });
    await tick();
    expect((await read(id)).transport_meeting_id).toBe('agent-lost');
    expect(transport.joins).toHaveLength(0);
  });

  it('fails a join that left nothing behind, instead of waiting forever', async () => {
    const id = await request();
    await occurrences.apply(id, 'join_started');
    await tick();
    expect(await read(id)).toMatchObject({ state: 'failed', state_reason: 'interrupted_while_joining' });
  });

  it('ends meetings of another mode once they are overdue, so their room is free again', async () => {
    const { occurrence } = await occurrences.request('weekly', 'another');
    await tick(89 * 60);
    expect((await read(occurrence.id)).state).toBe('requested');
    await tick(91 * 60);
    expect(await read(occurrence.id)).toMatchObject({ state: 'ended', state_reason: 'abandoned' });
  });

  it('removes agents that belong to no live meeting', async () => {
    const id = await request();
    await occurrences.apply(id, 'ended');
    transport.agents.set('agent-orphan', { transportMeetingId: 'agent-orphan', occurrenceId: id });
    await tick();
    expect(transport.left).toEqual(['agent-orphan']);
  });
});

describe('leaving', () => {
  const admitted = async () => {
    const id = await request();
    await tick();
    await status(id, 'active');
    transport.statusOf = 'active';
    return id;
  };

  it('leaves when asked', async () => {
    const id = await admitted();
    await occurrences.requestStop(id);
    await tick();
    expect(await read(id)).toMatchObject({ state: 'ended', state_reason: 'requested' });
    expect(transport.agents.size).toBe(0);
  });

  it('leaves at the duration limit', async () => {
    const id = await admitted();
    await tick(89 * 60);
    expect((await read(id)).state).toBe('active');
    await tick(91 * 60);
    expect(await read(id)).toMatchObject({ state: 'ended', state_reason: 'time_limit' });
  });

  it('gives up when nobody lets it in', async () => {
    const id = await request();
    await tick();
    await status(id, 'awaiting_admission');
    await tick(601);
    expect(await read(id)).toMatchObject({ state: 'failed', state_reason: 'not_admitted' });
    expect(transport.agents.size).toBe(0);
  });

  it('leaves after being degraded for too long', async () => {
    const id = await admitted();
    await occurrences.apply(id, 'degraded', 'voice_unavailable');
    await tick(121);
    expect(await read(id)).toMatchObject({ state: 'ended', state_reason: 'voice_unavailable' });
  });

  it('notices a meeting that ended while its event was lost', async () => {
    const id = await admitted();
    transport.statusOf = 'ended';
    await tick(61);
    expect((await read(id)).state).toBe('ended');
  });

  it('stays "leaving" until the agent is really gone', async () => {
    const id = await admitted();
    transport.leaveFailures = 1;
    await occurrences.requestStop(id);
    await orchestrator.tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await read(id)).state).toBe('leaving');
    await orchestrator.beforeApplicationShutdown();
    expect((await read(id)).state).toBe('ended');
    expect(transport.agents.size).toBe(0);
  });

  it('leaves when asked while the provider is slow to report', async () => {
    const id = await admitted();
    transport.isSlow = true;
    await orchestrator.tick(new Date(Date.now() + 61_000));
    await occurrences.requestStop(id);
    await orchestrator.tick(new Date(Date.now() + 62_000));
    await expect.poll(async () => (await read(id)).state).toBe('ended');
  });

  it('takes out an agent whose join was still under way when the server stopped', async () => {
    let release: () => void = () => undefined;
    transport.beforeJoining = () => new Promise((resolve) => (release = resolve));
    const id = await request();
    await orchestrator.tick();
    await expect.poll(() => transport.joins.length).toBe(1);
    const stopped = orchestrator.beforeApplicationShutdown();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await stopped;
    expect(transport.agents.size).toBe(0);
    expect((await read(id)).state).toBe('ended');
  });

  it('takes its agents out when the server stops', async () => {
    const id = await admitted();
    await orchestrator.beforeApplicationShutdown();
    expect(await read(id)).toMatchObject({ state: 'ended', state_reason: 'server_stopped' });
    expect(transport.agents.size).toBe(0);
  });
});

describe('provider events', () => {
  it('applies a repeated event once and ignores one that arrives too late', async () => {
    const id = await request();
    await tick();
    let changes = 0;
    signals.on('stateChanged', () => (changes += 1));
    await Promise.all([status(id, 'active', 'message-1'), status(id, 'active', 'message-1')]);
    expect(changes).toBe(1);
    await status(id, 'awaiting_admission');
    expect((await read(id)).state).toBe('active');
    await status(id, 'ended');
    await status(id, 'active');
    expect((await read(id)).state).toBe('ended');
  });

  it('delivers a repeated chat message once', async () => {
    const id = await request();
    await tick();
    const heard: string[] = [];
    signals.on('chat', (_id, _name, text) => heard.push(text));
    const message: TransportEvent = {
      type: 'chat',
      occurrenceId: id,
      transportMeetingId: `agent-${transport.joins[0]?.joinKey}`,
      at: new Date(),
      participant: { id: '7', displayName: 'Dana' },
      text: 'hello',
    };
    await events.receive('chat-1', message);
    await events.receive('chat-1', message);
    expect(heard).toEqual(['hello']);
  });

  it('keeps the newest presence when join and leave arrive in the wrong order', async () => {
    const id = await request();
    await tick();
    const presence = (present: boolean, at: string): TransportEvent => ({
      type: 'presence',
      occurrenceId: id,
      transportMeetingId: `agent-${transport.joins[0]?.joinKey}`,
      at: new Date(at),
      participant: { id: '7', displayName: 'Dana' },
      present,
    });
    await events.receive('leave', presence(false, '2026-01-01T10:05:00Z'));
    await events.receive('join', presence(true, '2026-01-01T10:00:00Z'));
    const participants = await fixture.database.selectFrom('occurrence_participant').selectAll().execute();
    expect(participants).toMatchObject([{ display_name: 'Dana', present: false }]);
  });

  it('ignores events from an agent that is not the one in this meeting', async () => {
    const id = await request();
    await tick();
    await events.receive('foreign', {
      type: 'status',
      occurrenceId: id,
      transportMeetingId: 'someone-else',
      at: new Date(),
      status: 'ended',
      reason: null,
    });
    expect((await read(id)).state).toBe('joining');
  });
});
