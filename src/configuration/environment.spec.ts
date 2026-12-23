import { expect, it } from 'vitest';
import { InvalidEnvironmentError, loadEnvironment, secretValues } from './environment.js';

const DATABASE_URL = 'postgres://meetbai:pw@localhost/meetbai';
const live = {
  MODE: 'live',
  DATABASE_URL,
  PUBLIC_BASE_URL: 'https://meetbai.example.org/ignored',
  RECALL_REGION: 'eu-central-1',
  RECALL_API_KEY: 'recall-key',
  RECALL_WEBHOOK_SECRETS: 'whsec_YWJj, whsec_ZGVm',
  OPENAI_API_KEY: 'openai-key',
  OPENAI_REALTIME_MODEL: 'realtime-model',
  OPENAI_VOICE: 'voice',
  OPENAI_TRANSCRIPTION_MODEL: 'transcription-model',
  OPENAI_EXTRACTION_MODEL: 'extraction-model',
};

it('starts in simulated mode with only a database', () => {
  expect(loadEnvironment({ DATABASE_URL }).MODE).toBe('simulated');
});

it('accepts a complete live configuration', () => {
  const environment = loadEnvironment(live);
  expect(environment).toMatchObject({
    PUBLIC_BASE_URL: 'https://meetbai.example.org',
    RECALL_WEBHOOK_SECRETS: ['whsec_YWJj', 'whsec_ZGVm'],
  });
});

it.each([
  ['PUBLIC_BASE_URL', 'http://meetbai.example.org'],
  ['RECALL_API_KEY', ''],
  ['RECALL_WEBHOOK_SECRETS', 'super-private-value'],
  ['VOICE_SESSION_MINUTES', '60'],
  ['OPENAI_TRANSCRIPTION_MODEL', 'gpt-live-transcribe'],
  ['OPENAI_TRANSCRIPTION_MODEL', 'gpt-realtime-whisper'],
])('rejects an unusable %s without printing its value', (name, value) => {
  let message = '';
  try {
    loadEnvironment({ ...live, [name]: value });
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidEnvironmentError);
    message = (error as Error).message;
  }
  expect(message).toContain(name);
  expect(message).not.toContain('super-private-value');
});

it('knows every secret that must never be logged', () => {
  expect(secretValues(loadEnvironment(live)).sort()).toEqual(
    [DATABASE_URL, 'pw', 'recall-key', 'openai-key', 'whsec_YWJj', 'whsec_ZGVm'].sort(),
  );
});
