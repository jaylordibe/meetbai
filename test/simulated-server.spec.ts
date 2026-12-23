import type { NestExpressApplication } from '@nestjs/platform-express';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadEnvironment } from '../src/configuration/environment.js';
import { LiveMeetings } from '../src/conversation/live-meetings.js';
import { MeetingSignals } from '../src/meetings/meeting-signals.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { type TransportEvent, TransportEvents } from '../src/meetings/transport-events.js';
import { createServer } from '../src/server.js';
import { SimulatedTransport } from '../src/transport/simulated/simulated-transport.js';
import { Fixture } from './support/database.js';

let fixture: Fixture;
let server: NestExpressApplication;
let address: string;

beforeAll(async () => {
  const created = await Fixture.create();
  fixture = created.fixture;
  server = await createServer(loadEnvironment({ DATABASE_URL: created.url }), pino({ level: 'silent' }));
  await server.listen(0, '127.0.0.1');
  address = await server.getUrl();
});
afterAll(async () => {
  await server.close();
  await fixture.database.destroy();
});

describe('a server in simulated mode', () => {
  it('starts without any provider credential and exposes nothing but health', async () => {
    expect((await fetch(`${address}/health/ready`)).status).toBe(200);
    for (const path of ['/agent', '/webhooks/recall', '/']) {
      expect((await fetch(`${address}${path}`, { method: path.startsWith('/web') ? 'POST' : 'GET' })).status).toBe(404);
    }
  });

  it('joins, introduces itself, stays quiet, answers when addressed, and leaves', { timeout: 20_000 }, async () => {
    const scope = await fixture.scope('product');
    await fixture.series({ slug: 'weekly', scopes: [scope] });
    const occurrences = server.get(Occurrences);
    const transport = server.get(SimulatedTransport);
    const { occurrence } = await occurrences.request('weekly', 'simulated');

    const room = await vi.waitFor(
      () => {
        const found = transport.roomOf(occurrence.id);
        expect(found?.heard).toHaveLength(1);
        return found;
      },
      { timeout: 5_000 },
    );
    expect(room?.heard[0]).toContain('AI participant');
    await vi.waitFor(() => expect(room?.presences.at(-1)).toBe('listening'));
    expect((await occurrences.find(occurrence.id))?.introduced_at).not.toBeNull();

    room?.say('We should ship on Friday.');
    room?.say('Aria, can you hear us?');
    await vi.waitFor(() => expect(room?.heard).toHaveLength(2), { timeout: 5_000 });

    const passages = await fixture.database.selectFrom('passage').select('body').orderBy('position').execute();
    expect(passages.map((passage) => passage.body)).toEqual(['We should ship on Friday.', 'Aria, can you hear us?']);

    room?.say('Aria, stop recording');
    await vi.waitFor(async () => expect((await occurrences.find(occurrence.id))?.state).toBe('ended'), { timeout: 5_000 });
    expect(await fixture.database.selectFrom('source').selectAll().execute()).toEqual([]);
    expect((await occurrences.find(occurrence.id))?.objected_at).not.toBeNull();
  });

  it('deletes the transcript for an objection that arrives after it has left', { timeout: 20_000 }, async () => {
    const occurrences = server.get(Occurrences);
    const { occurrence } = await occurrences.request('weekly', 'simulated');
    const room = await vi.waitFor(
      () => {
        const found = server.get(SimulatedTransport).roomOf(occurrence.id);
        expect(found?.presences.at(-1)).toBe('listening');
        return found;
      },
      { timeout: 5_000 },
    );
    room?.say('Something private.');
    const sources = () => fixture.database.selectFrom('source').select('id').where('occurrence_id', '=', occurrence.id).execute();
    await vi.waitFor(async () => expect(await sources()).toHaveLength(1));
    room?.say('Aria, leave');
    await vi.waitFor(async () => expect((await occurrences.find(occurrence.id))?.state).toBe('ended'), { timeout: 5_000 });
    expect(await sources()).toHaveLength(1);
    const objection = (transportMeetingId: string): TransportEvent => ({
      type: 'chat',
      occurrenceId: occurrence.id,
      transportMeetingId,
      at: new Date(),
      participant: { id: '9', displayName: 'Lee' },
      text: 'Aria, stop recording',
    });
    const events = server.get(TransportEvents);
    const passedOn = vi.fn();
    server.get(MeetingSignals).on('chat', passedOn);
    await events.receive('foreign-objection', objection('another-agent'));
    expect(passedOn).not.toHaveBeenCalled();
    await events.receive('late-objection', objection((await occurrences.find(occurrence.id))?.transport_meeting_id ?? ''));
    await vi.waitFor(async () => expect(await sources()).toEqual([]));
  });

  it('takes the agent out directly when the request to leave cannot be stored', async () => {
    const occurrences = server.get(Occurrences);
    const { occurrence } = await occurrences.request('weekly', 'simulated');
    await fixture.database.updateTable('meeting_occurrence').set({ transport_meeting_id: 'agent-1' }).where('id', '=', occurrence.id).execute();
    const host = await server.get(LiveMeetings).createHost(occurrence.id);
    const leave = vi.spyOn(server.get(SimulatedTransport), 'leave');
    vi.spyOn(occurrences, 'requestStop').mockRejectedValueOnce(new Error('database down'));
    await expect(host.requestLeave()).rejects.toThrow('database down');
    expect(leave).toHaveBeenCalledWith('agent-1');
  });
});
