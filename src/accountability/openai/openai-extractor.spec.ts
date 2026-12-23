import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { OpenAiExtractor } from './openai-extractor.js';

let server: Server;
let extractor: OpenAiExtractor;
let request: Record<string, unknown>;
let reply: { status: number; body: unknown };

beforeEach(async () => {
  server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      request = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      response.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  extractor = new OpenAiExtractor(
    { OPENAI_API_KEY: 'openai-test-key', OPENAI_EXTRACTION_MODEL: 'configured-model' },
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  );
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const excerpt = { title: 'Weekly', date: '2026-03-02', passages: [{ number: 1, speaker: 'Dana', text: 'I will send it.' }] };
const answer = (text: string, status = 'completed') => ({
  status: 200,
  body: {
    id: 'response-1',
    object: 'response',
    status,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
  },
});

it('asks for structured output that OpenAI does not store, and returns it', async () => {
  const records = { commitments: [], decisions: [{ statement: 'Ship', passage: 1, quote: 'send it' }] };
  reply = answer(JSON.stringify(records));
  expect(await extractor.extract(excerpt)).toEqual(records);
  expect(request).toMatchObject({ model: 'configured-model', store: false, text: { format: { type: 'json_schema', strict: true } } });
  expect(request['instructions']).not.toContain('I will send it.');
});

it.each([
  ['a cut-off answer', () => answer('{"commitments":[', 'incomplete'), 'openai_extraction_incomplete'],
  ['something that is not the agreed shape', () => answer('{"commitments":"none"}'), 'openai_extraction_unreadable'],
  ['a refused request', () => ({ status: 400, body: { error: { message: 'I will send it.' } } }), 'openai_http_400'],
])('reports %s without repeating what was said', async (_name, make, message) => {
  reply = make();
  const error = await extractor.extract(excerpt).catch((thrown: unknown) => thrown as Error);
  expect((error as Error).message).toBe(message);
  expect((error as Error).cause).toBeUndefined();
});
