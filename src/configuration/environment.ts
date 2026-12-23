import { readFileSync } from 'node:fs';
import { z } from 'zod';

const SECRET_NAMES = [
  'DATABASE_URL',
  'RECALL_API_KEY',
  'RECALL_WEBHOOK_SECRETS',
  'OPENAI_API_KEY',
] as const;

const wholeNumber = (fallback: number, minimum = 1, maximum = 100_000) =>
  z.coerce.number().int().min(minimum).max(maximum).default(fallback);

const shared = {
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
  PORT: wholeNumber(3000, 0, 65_535),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug']).default('info'),
  OPERATOR_NAME: z.string().optional(),
  MAX_MEETING_MINUTES: wholeNumber(90, 1, 480),
  MAX_CONCURRENT_MEETINGS: wholeNumber(2, 1, 50),
  MAX_RESPONSES_PER_MEETING: wholeNumber(100),
  MAX_JOIN_ATTEMPTS: wholeNumber(4, 1, 10),
  // Recall.ai waits at most ten minutes to be admitted to Google Meet.
  ADMISSION_TIMEOUT_SECONDS: wholeNumber(600, 30, 600),
  DEGRADED_TIMEOUT_SECONDS: wholeNumber(120, 10, 3600),
  FOLLOW_UP_WINDOW_SECONDS: wholeNumber(20, 0, 120),
  // OpenAI ends Realtime sessions at 60 minutes; the replacement must be ready before that.
  VOICE_SESSION_MINUTES: wholeNumber(50, 1, 55),
};

const simulated = z.object({ MODE: z.literal('simulated'), ...shared });

const live = z.object({
  MODE: z.literal('live'),
  ...shared,
  PUBLIC_BASE_URL: z
    .url({ protocol: /^https$/, error: 'must be an https:// URL' })
    .transform((url) => new URL(url).origin),
  RECALL_REGION: z.enum(['us-east-1', 'us-west-2', 'eu-central-1', 'ap-northeast-1']),
  RECALL_API_KEY: z.string().min(1),
  RECALL_WEBHOOK_SECRETS: z
    .string()
    .transform((value) => value.split(',').map((secret) => secret.trim()).filter(Boolean))
    .pipe(z.array(z.string().regex(/^whsec_[A-Za-z0-9+/]+=*$/, 'each secret must start with whsec_')).min(1)),
  RECALL_BOT_VARIANT: z.enum(['web', 'web_4_core', 'web_gpu']).default('web_4_core'),
  OPENAI_API_KEY: z.string().min(1),
  OPENAI_REALTIME_MODEL: z.string().min(1),
  OPENAI_VOICE: z.string().min(1),
  OPENAI_TRANSCRIPTION_MODEL: z
    .string()
    .min(1)
    // These do not work with turn detection, so the agent would never know that someone finished speaking.
    .refine((model) => !/^gpt-(?:live-transcribe|realtime-whisper)/.test(model), 'does not support turn detection; use for example gpt-transcribe'),
  OPENAI_EXTRACTION_MODEL: z.string().min(1),
});

const environmentSchema = z.discriminatedUnion('MODE', [simulated, live]);

export type Environment = z.infer<typeof environmentSchema>;
export type LiveEnvironment = Extract<Environment, { MODE: 'live' }>;

export class InvalidEnvironmentError extends Error {}

/** Reads and validates configuration. Error messages name variables, never their values. */
export function loadEnvironment(source: NodeJS.ProcessEnv = process.env): Environment {
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && value !== '') values[name] = value;
  }
  for (const name of SECRET_NAMES) {
    const path = values[`${name}_FILE`];
    if (path !== undefined) values[name] = readFileSync(path, 'utf8').trim();
  }
  const result = environmentSchema.safeParse({ ...values, MODE: values['MODE'] ?? 'simulated' });
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
    throw new InvalidEnvironmentError(`Invalid configuration:\n${problems.join('\n')}`);
  }
  return result.data;
}

/** Every configured value that must never appear in a log line. */
export function secretValues(environment: Environment): string[] {
  const databasePassword = decodeURIComponent(new URL(environment.DATABASE_URL).password);
  const secrets = [environment.DATABASE_URL, databasePassword];
  if (environment.MODE === 'live') {
    secrets.push(environment.RECALL_API_KEY, environment.OPENAI_API_KEY, ...environment.RECALL_WEBHOOK_SECRETS);
  }
  return secrets.filter((secret) => secret.length > 0);
}
