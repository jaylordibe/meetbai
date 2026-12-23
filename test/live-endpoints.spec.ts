import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createHmac } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ConfigurationModule } from '../src/configuration/configuration.module.js';
import { loadEnvironment } from '../src/configuration/environment.js';
import { DatabaseModule } from '../src/database/database.module.js';
import { hashMediaToken } from '../src/meetings/media-token.js';
import { MeetingSignals } from '../src/meetings/meeting-signals.js';
import { MeetingsModule } from '../src/meetings/meetings.module.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { ObservabilityModule } from '../src/observability/observability.module.js';
import type { MediaChannel } from '../src/transport/media-channel.js';
import { TransportModule } from '../src/transport/transport.module.js';
import { Fixture } from './support/database.js';

const ORIGIN = 'https://meetbai.example.test';
let fixture: Fixture;
let server: NestExpressApplication;
let address: string;
let occurrenceId: string;

/** The public endpoints of live mode without the orchestrator, so no provider can be contacted. */
@Module({})
class PublicEndpointsModule {}

beforeAll(async () => {
  const created = await Fixture.create();
  fixture = created.fixture;
  const environment = loadEnvironment({
    MODE: 'live',
    DATABASE_URL: created.url,
    PUBLIC_BASE_URL: ORIGIN,
    RECALL_REGION: 'us-east-1',
    RECALL_API_KEY: 'recall-test-key',
    RECALL_WEBHOOK_SECRETS: `whsec_${Buffer.from('signing key').toString('base64')}`,
    OPENAI_API_KEY: 'openai-test-key',
    OPENAI_REALTIME_MODEL: 'model',
    OPENAI_VOICE: 'voice',
    OPENAI_TRANSCRIPTION_MODEL: 'model',
    OPENAI_EXTRACTION_MODEL: 'model',
  });
  server = await NestFactory.create<NestExpressApplication>(
    {
      module: PublicEndpointsModule,
      imports: [
        ConfigurationModule.with(environment),
        ObservabilityModule.with(pino({ level: 'silent' })),
        DatabaseModule,
        MeetingsModule,
        TransportModule.for('live'),
      ],
    },
    { rawBody: true, logger: false },
  );
  await server.listen(0, '127.0.0.1');
  address = await server.getUrl();
  await fixture.series({ slug: 'weekly' });
});
afterAll(async () => {
  await server.close();
  await fixture.database.destroy();
});

beforeEach(async () => {
  await fixture.database.updateTable('meeting_occurrence').set({ state: 'ended', media_token_hash: null }).execute();
  const occurrences = server.get(Occurrences);
  occurrenceId = (await occurrences.request('weekly', 'recall')).occurrence.id;
  await occurrences.apply(occurrenceId, 'join_started');
  await fixture.database
    .updateTable('meeting_occurrence')
    .set({ media_token_hash: hashMediaToken('good-token') })
    .where('id', '=', occurrenceId)
    .execute();
});

describe('webhook', () => {
  const post = (options: { key?: string; id?: string } = {}) => {
    const body = JSON.stringify({
      event: 'bot.in_waiting_room',
      data: {
        data: { code: 'in_waiting_room', sub_code: null, updated_at: new Date().toISOString() },
        bot: { id: `bot-${occurrenceId}`, metadata: { meetbai_occurrence: occurrenceId } },
      },
    });
    const id = options.id ?? crypto.randomUUID();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', options.key ?? 'signing key').update(`${id}.${timestamp}.${body}`).digest('base64');
    return fetch(`${address}/webhooks/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` },
      body,
    });
  };
  const state = async () => (await server.get(Occurrences).find(occurrenceId))?.state;

  it('applies an authentic event', async () => {
    expect((await post()).status).toBe(204);
    expect(await state()).toBe('awaiting_admission');
  });

  it('accepts a repeated delivery without applying it again', async () => {
    expect((await post({ id: 'delivery-1' })).status).toBe(204);
    await server.get(Occurrences).apply(occurrenceId, 'ended');
    expect((await post({ id: 'delivery-1' })).status).toBe(204);
    expect(await fixture.database.selectFrom('received_message').selectAll().where('message_id', 'like', '%delivery-1').execute()).toHaveLength(1);
  });

  it('refuses a forged event and changes nothing', async () => {
    expect((await post({ key: 'wrong key' })).status).toBe(401);
    expect(await state()).toBe('joining');
  });
});

describe('agent page', () => {
  it('serves only its own files, under a strict content policy', async () => {
    const page = await fetch(`${address}/agent?token=anything`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('content-security-policy')).toContain('connect-src wss://meetbai.example.test');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    for (const name of ['page.js', 'audio-worklet.js', 'playback-queue.js', 'page.css']) {
      expect((await fetch(`${address}/agent/${name}`)).status).toBe(200);
    }
    for (const name of ['constructor', '..%2F..%2Fpackage.json', 'index.html']) {
      expect((await fetch(`${address}/agent/${name}`)).status).toBe(404);
    }
  });
});

describe('audio connection', () => {
  const open = (token: string, origin = ORIGIN) =>
    new Promise<WebSocket | number>((resolve) => {
      const socket = new WebSocket(`${address.replace('http', 'ws')}/agent/media?token=${token}`, { origin });
      socket.once('open', () => resolve(socket));
      socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      socket.on('error', () => undefined);
    });

  it('refuses a wrong token, a foreign page, and a finished meeting', async () => {
    expect(await open('bad-token')).toBe(401);
    expect(await open('good-token', 'https://attacker.example.test')).toBe(401);
    await server.get(Occurrences).apply(occurrenceId, 'ended');
    expect(await open('good-token')).toBe(401);
  });

  it('carries audio both ways and reports what was heard when stopped', async () => {
    const connected = new Promise<MediaChannel>((resolve) => {
      server.get(MeetingSignals).once('mediaConnected', (_id, media) => resolve(media));
    });
    const socket = (await open('good-token')) as WebSocket;
    const media = await connected;
    const audio = vi.fn();
    const playbackFinished = vi.fn();
    media.listen({ audio, playbackFinished, closed: vi.fn() });
    socket.send(Buffer.from([1, 0, 2, 0]));
    await vi.waitFor(() => expect(audio).toHaveBeenCalledWith(Buffer.from([1, 0, 2, 0])));

    const controls: string[] = [];
    socket.on('message', (message: Buffer, isBinary) => {
      if (isBinary) return;
      const { type } = JSON.parse(message.toString()) as { type: string };
      controls.push(type);
      if (type === 'stop') socket.send(JSON.stringify({ type: 'stopped', heardMilliseconds: 99_999 }));
      if (type === 'end') socket.send(JSON.stringify({ type: 'finished' }));
    });
    media.startUtterance();
    media.play(Buffer.alloc(48 * 500));
    expect(await media.stopPlayback()).toBe(500);
    media.startUtterance();
    media.endUtterance();
    await vi.waitFor(() => expect(playbackFinished).toHaveBeenCalledOnce());
    expect(controls).toEqual(['start', 'stop', 'start', 'end']);
    socket.close();
  });
});
