import type { NestExpressApplication } from '@nestjs/platform-express';
import { pino } from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import { ExtractionWorker } from '../src/accountability/extraction-worker.js';
import { loadEnvironment } from '../src/configuration/environment.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { createServer } from '../src/server.js';
import type { SimulatedRoom } from '../src/transport/simulated/simulated-room.js';
import { SimulatedTransport } from '../src/transport/simulated/simulated-transport.js';
import { Fixture } from './support/database.js';

const WAIT = { timeout: 6_000 };
let server: NestExpressApplication | undefined;
afterEach(() => server?.close());

async function start(url: string): Promise<NestExpressApplication> {
  server = await createServer(loadEnvironment({ DATABASE_URL: url }), pino({ level: 'silent' }));
  await server.listen(0, '127.0.0.1');
  return server;
}

async function enter(application: NestExpressApplication, slug: string): Promise<SimulatedRoom> {
  const { occurrence } = await application.get(Occurrences).request(slug, 'simulated');
  return vi.waitFor(() => {
    const room = application.get(SimulatedTransport).roomOf(occurrence.id);
    if (room?.presences.at(-1) !== 'listening') throw new Error('not listening yet');
    return room;
  }, WAIT);
}

async function ask(room: SimulatedRoom, question: string): Promise<string> {
  const heard = room.heard.length;
  room.say(question);
  await vi.waitFor(() => expect(room.heard.length).toBeGreaterThan(heard), WAIT);
  return room.heard.at(-1) ?? '';
}

it('answers about an earlier meeting after a full restart, and only where that is allowed', { timeout: 40_000 }, async () => {
  const { fixture, url } = await Fixture.create();
  const product = await fixture.scope('product');
  await fixture.series({ slug: 'weekly', scopes: [product] });
  await fixture.series({ slug: 'outsiders', scopes: [await fixture.scope('finance')] });

  const first = await start(url);
  const earlier = await enter(first, 'weekly');
  earlier.say("I'll send the pricing draft by 2026-04-10.");
  await vi.waitFor(async () => expect(await fixture.database.selectFrom('passage').selectAll().execute()).toHaveLength(1), WAIT);
  await first.close();

  const second = await start(url);
  await second.get(ExtractionWorker).runOnce(Date.now() + 60_000);
  const later = await enter(second, 'weekly');
  const commitments = await ask(later, 'Aria, what did we commit to last time?');
  expect(commitments).toContain('send the pricing draft');
  expect(commitments).toContain('due 2026-04-10');
  expect(commitments).toContain('(proposed)');
  expect(await ask(later, 'Aria, what was said about the pricing draft?')).toContain('From weekly on');
  await vi.waitFor(() => expect(later.chat.some((message) => message.startsWith('Sources: weekly, '))).toBe(true), WAIT);

  const elsewhere = await enter(second, 'outsiders');
  expect(await ask(elsewhere, 'Aria, what was said about the pricing draft?')).toContain('found nothing');
  await fixture.database.destroy();
});
