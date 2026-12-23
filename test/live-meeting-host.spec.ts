import type { NestExpressApplication } from '@nestjs/platform-express';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { raiseAccessVersion } from '../src/authorization/access-version.js';
import { loadEnvironment } from '../src/configuration/environment.js';
import { LiveMeetings } from '../src/conversation/live-meetings.js';
import { Retention, RetentionSchedule } from '../src/knowledge/retention.js';
import { MeetingOrchestrator } from '../src/meetings/meeting-orchestrator.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { createServer } from '../src/server.js';
import { Fixture } from './support/database.js';

/** How a conversation is wired to the database, which its own tests replace with a double. */
let fixture: Fixture;
let server: NestExpressApplication;
let occurrences: Occurrences;
let id: string;

beforeAll(async () => {
  const created = await Fixture.create();
  fixture = created.fixture;
  server = await createServer(loadEnvironment({ DATABASE_URL: created.url, MAX_RESPONSES_PER_MEETING: '2' }), pino({ level: 'silent' }));
  // Not initialized: nothing may act on these meetings except the test.
  occurrences = server.get(Occurrences);
  await fixture.series({ slug: 'weekly' });
});
afterAll(async () => {
  await server.close();
  await fixture.database.destroy();
});
beforeEach(async () => {
  id = (await occurrences.request('weekly', 'simulated')).occurrence.id;
  await occurrences.apply(id, 'join_started');
  await occurrences.apply(id, 'admitted');
});
afterEach(async () => {
  vi.useRealTimers();
  await occurrences.apply(id, 'ended');
});
const host = () => server.get(LiveMeetings).createHost(id);

it('stores the retention period it announced, and keeps announcing that one', async () => {
  const { retention_days: configured } = await fixture.database.selectFrom('organization').select('retention_days').executeTakeFirstOrThrow();
  await (await host()).markIntroduced();
  expect(await occurrences.find(id)).toMatchObject({ announced_retention_days: configured });
  expect((await occurrences.find(id))?.introduced_at).not.toBeNull();
  await fixture.database.updateTable('organization').set({ retention_days: configured + 100 }).execute();
  expect((await host()).identity.retentionDays).toBe(configured);
  await fixture.database.updateTable('organization').set({ retention_days: configured }).execute();
});

it('stops answering at the configured limit, also after a restart', async () => {
  expect(await (await host()).spendResponse()).toBe(true);
  expect(await (await host()).spendResponse()).toBe(true);
  expect(await (await host()).spendResponse()).toBe(false);
});

it('notices when access was narrowed', async () => {
  const meeting = await host();
  const before = (await meeting.access()).version;
  expect((await meeting.access()).version).toBe(before);
  await raiseAccessVersion(fixture.database);
  expect((await meeting.access()).version).not.toBe(before);
});

it('leaves after a restart when someone had objected', async () => {
  await fixture.database.updateTable('meeting_occurrence').set({ objected_at: new Date() }).where('id', '=', id).execute();
  await server.get(LiveMeetings).onApplicationBootstrap();
  expect((await occurrences.find(id))?.stop_requested_at).not.toBeNull();
});

it('becomes degraded, and then leaves, when the audio of the room never connects', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await server.get(LiveMeetings).onApplicationBootstrap();
  await vi.advanceTimersByTimeAsync(31_000);
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await occurrences.find(id)).toMatchObject({ state: 'degraded', state_reason: 'audio_never_connected' }));
  const orchestrator = server.get(MeetingOrchestrator);
  await orchestrator.tick(new Date(Date.now() + 121_000));
  await orchestrator.idle();
  expect(await occurrences.find(id)).toMatchObject({ state: 'ended', state_reason: 'audio_never_connected' });
});

it('removes expired text every hour without being asked', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = vi.spyOn(server.get(Retention), 'run').mockResolvedValue({ sources: 0, meetings: 0 });
  const schedule = server.get(RetentionSchedule);
  schedule.onApplicationBootstrap();
  await vi.advanceTimersByTimeAsync(2 * 3_600_000 + 300_000);
  schedule.onModuleDestroy();
  expect(run.mock.calls.length).toBeGreaterThanOrEqual(3);
  run.mockRestore();
});
