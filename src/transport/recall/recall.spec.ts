import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type LiveEnvironment, loadEnvironment } from '../../configuration/environment.js';
import type { JoinRequest } from '../meeting-transport.js';
import { parseRecallEvent } from './recall-events.js';
import { verifySignature } from './recall-signature.js';
import { RecallTransport } from './recall-transport.js';

const SECRET = `whsec_${Buffer.from('a test signing key').toString('base64')}`;
const NOW = new Date('2026-03-01T12:00:00Z');
const TIMESTAMP = String(NOW.getTime() / 1000);
const BODY = Buffer.from('{"event":"bot.done"}');

const sign = (id: string, timestamp: string, body: Buffer) =>
  `v1,${createHmac('sha256', 'a test signing key').update(`${id}.${timestamp}.${body.toString()}`).digest('base64')}`;

describe('webhook signatures', () => {
  const valid = { messageId: 'message-1', timestamp: TIMESTAMP, signature: sign('message-1', TIMESTAMP, BODY), body: BODY };

  it('accepts a valid signature, also next to an old one during rotation', () => {
    expect(verifySignature(valid, [SECRET], NOW)).toBe('message-1');
    const rotated = { ...valid, signature: `v1,b2xk v2,eA== ${valid.signature}` };
    expect(verifySignature(rotated, ['whsec_b2xk', SECRET], NOW)).toBe('message-1');
  });

  it.each([
    ['a changed body', { ...valid, body: Buffer.from('{"event":"bot.fatal"}') }],
    ['a changed ID', { ...valid, messageId: 'message-2' }],
    ['a missing signature', { ...valid, signature: undefined }],
    ['another scheme only', { ...valid, signature: valid.signature.replace('v1', 'v2') }],
    ['a truncated signature', { ...valid, signature: valid.signature.slice(0, 20) }],
  ])('rejects %s', (_name, request) => {
    expect(verifySignature(request, [SECRET], NOW)).toBeUndefined();
  });

  it('rejects an authentic request that is replayed later', () => {
    expect(verifySignature(valid, [SECRET], new Date(NOW.getTime() + 301_000))).toBeUndefined();
  });

  it('rejects a signature made with a different secret', () => {
    expect(verifySignature(valid, ['whsec_b3RoZXI='], NOW)).toBeUndefined();
  });
});

describe('events', () => {
  const occurrenceId = '0b8f8f0e-6a43-4c39-8d5e-0d2f6a1f7c11';
  const bot = { id: 'bot-1', metadata: { meetbai_occurrence: occurrenceId } };

  it('translates documented status codes and ignores unknown ones', () => {
    const status = (code: string) =>
      parseRecallEvent({ event: `bot.${code}`, data: { data: { code, sub_code: null, updated_at: '2026-03-01T12:00:00Z' }, bot } });
    expect(status('in_waiting_room')).toMatchObject({ type: 'status', status: 'awaiting_admission', occurrenceId });
    expect(status('in_call_recording')).toMatchObject({ status: 'active' });
    expect(status('fatal')).toMatchObject({ status: 'failed' });
    expect(status('something_new')).toBeUndefined();
  });

  it('translates participant events', () => {
    const participant = (event: string, data: unknown = null) =>
      parseRecallEvent({
        event: `participant_events.${event}`,
        data: { data: { participant: { id: 7, name: null }, timestamp: { absolute: '2026-03-01T12:00:00Z' }, data }, bot },
      });
    expect(participant('join')).toMatchObject({ type: 'presence', present: true, participant: { id: '7' } });
    expect(participant('leave')).toMatchObject({ type: 'presence', present: false });
    expect(participant('speech_on')).toMatchObject({ type: 'speech', speaking: true });
    expect(participant('speech_off')).toMatchObject({ type: 'speech', speaking: false });
    expect(participant('chat_message', { text: 'hello', to: 'everyone' })).toMatchObject({ type: 'chat', text: 'hello' });
    expect(participant('webcam_on')).toBeUndefined();
  });

  it('ignores agents that were not created by this product', () => {
    expect(parseRecallEvent({ event: 'bot.done', data: { data: {}, bot: { id: 'x', metadata: {} } } })).toBeUndefined();
    expect(parseRecallEvent('nonsense')).toBeUndefined();
  });
});

describe('requests', () => {
  const received: { method?: string; url?: string; headers: IncomingMessage['headers']; body: string }[] = [];
  let reply: () => { status: number; body?: unknown; headers?: Record<string, string> };
  let server: Server;
  let transport: RecallTransport;

  beforeEach(async () => {
    received.length = 0;
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const { method, url, headers } = request;
        received.push({ method, url, headers, body: Buffer.concat(chunks).toString() } as (typeof received)[number]);
        const { status, body, headers: replyHeaders } = reply();
        response.writeHead(status, replyHeaders).end(body === undefined ? undefined : JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const environment = loadEnvironment({
      MODE: 'live',
      DATABASE_URL: 'postgres://unused',
      PUBLIC_BASE_URL: 'https://meetbai.example.test',
      RECALL_REGION: 'us-east-1',
      RECALL_API_KEY: 'recall-test-key',
      RECALL_WEBHOOK_SECRETS: SECRET,
      OPENAI_API_KEY: 'openai-test-key',
      OPENAI_REALTIME_MODEL: 'model',
      OPENAI_VOICE: 'voice',
      OPENAI_TRANSCRIPTION_MODEL: 'model',
      OPENAI_EXTRACTION_MODEL: 'model',
    }) as LiveEnvironment;
    transport = new RecallTransport(environment, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  const join: JoinRequest = {
    occurrenceId: 'occurrence-1',
    installationId: 'installation-1',
    conferenceUrl: 'https://meet.google.com/abc-defg-hij',
    displayName: 'Aria (AI)',
    joinKey: 'join-key-1',
    mediaToken: 'page-token',
    maximumMinutes: 90,
    admissionTimeoutSeconds: 600,
  };

  it('creates an agent with zero retention, an idempotency key and a hard time limit', async () => {
    reply = () => ({ status: 201, body: { id: 'bot-1' } });
    expect(await transport.join(join)).toBe('bot-1');
    const [request] = received;
    expect(request?.headers).toMatchObject({ authorization: 'Token recall-test-key', 'idempotency-key': 'join-key-1' });
    const body = JSON.parse(request?.body ?? '') as Record<string, unknown>;
    expect(body).toMatchObject({
      meeting_url: join.conferenceUrl,
      bot_name: 'Aria (AI)',
      output_media: { camera: { kind: 'webpage', config: { url: 'https://meetbai.example.test/agent?token=page-token' } } },
      recording_config: { retention: null, video_mixed_mp4: null },
      automatic_leave: { waiting_room_timeout: 600, in_call_recording_timeout: 5460, in_call_not_recording_timeout: 5460 },
    });
    expect((body['recording_config'] as Record<string, unknown>)['realtime_endpoints']).toEqual([
      {
        type: 'webhook',
        url: 'https://meetbai.example.test/webhooks/recall',
        events: ['join', 'leave', 'update', 'speech_on', 'speech_off', 'chat_message'].map((event) => `participant_events.${event}`),
      },
    ]);
  });

  it.each([
    [400, true],
    [401, true],
    [409, false],
    [429, false],
    [507, false],
  ])('treats HTTP %i as permanent: %s', async (status, permanent) => {
    reply = () => ({ status, body: { detail: 'echoes page-token' }, headers: { 'retry-after': '7' } });
    const error = await transport.join(join).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ permanent, retryAfterSeconds: 7, message: `recall_http_${status}` });
    expect(JSON.stringify(error)).not.toContain('page-token');
  });

  it('waits for capacity, and asks for a new key only when the old one would replay an error', async () => {
    const failure = async (status: number) => {
      reply = () => ({ status });
      return transport.join(join).catch((thrown: unknown) => thrown);
    };
    expect(await failure(507)).toMatchObject({ retryAfterSeconds: 60, needsNewKey: false });
    expect(await failure(500)).toMatchObject({ permanent: false, needsNewKey: true });
    expect(await failure(502)).toMatchObject({ permanent: false, needsNewKey: false });
  });

  it('posts chat to everyone in the meeting', async () => {
    reply = () => ({ status: 200, body: {} });
    await transport.postChat('bot-1', 'Hello');
    expect(received[0]).toMatchObject({ method: 'POST', url: '/api/v1/bot/bot-1/send_chat_message/' });
    expect(JSON.parse(received[0]?.body ?? '')).toEqual({ to: 'everyone', message: 'Hello' });
  });

  it('never repeats an unreadable response', async () => {
    server.removeAllListeners('request').on('request', (_request, response) => void response.end('<html>page-token</html>'));
    const error = await transport.status('bot-1').catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ message: 'recall_unreadable', permanent: false });
    expect(JSON.stringify(error)).not.toContain('page-token');
  });

  it('reports a meeting that broke off as failed, although Recall.ai ends every agent with "done"', async () => {
    reply = () => ({ status: 200, body: { id: 'bot-1', status_changes: ['in_call_recording', 'fatal', 'done'].map((code) => ({ code })) } });
    expect(await transport.status('bot-1')).toBe('failed');
  });

  it('treats leaving a finished meeting as done', async () => {
    reply = () => ({ status: 400, body: { code: 'cannot_command_completed_bot' } });
    await expect(transport.leave('bot-1')).resolves.toBeUndefined();
    reply = () => ({ status: 500 });
    await expect(transport.leave('bot-1')).rejects.toThrow('recall_http_500');
  });

  it('follows pages on its own host only, and keeps only this installation', async () => {
    const pages = [
      {
        next: 'https://attacker.example.test/api/v1/bot/?cursor=2',
        results: [
          { id: 'ours', metadata: { meetbai_installation: 'installation-1', meetbai_occurrence: 'one' } },
          { id: 'theirs', metadata: { meetbai_installation: 'installation-2', meetbai_occurrence: 'two' } },
        ],
      },
      { next: null, results: [{ id: 'unrelated', metadata: null }] },
    ];
    reply = () => ({ status: 200, body: pages.shift() });
    expect(await transport.findLive('installation-1')).toEqual([{ transportMeetingId: 'ours', occurrenceId: 'one' }]);
    expect(received[1]?.url).toBe('/api/v1/bot/?cursor=2');
  });
});
