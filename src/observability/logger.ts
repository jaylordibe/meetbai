import type { LoggerService } from '@nestjs/common';
import { type DestinationStream, type Logger, pino } from 'pino';

export const LOGGER = Symbol('LOGGER');

const REDACTED = '[redacted]';
const TOKEN_IN_URL = /([?&]token=)[\w-]+/g;

/** Database errors carry the rejected row in other fields, so only these are ever logged. */
function describeError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = 'code' in error ? error.code : undefined;
  return { type: error.name, message: error.message, code, stack: error.stack };
}

/**
 * Secrets are removed from the finished line, not from named fields, so a key that
 * arrives inside an error message or an unexpected property is caught too.
 */
export function createLogger(level: string, secrets: string[], destination?: DestinationStream): Logger {
  const longestFirst = [...secrets].sort((first, second) => second.length - first.length);
  const redact = (line: string) =>
    longestFirst
      .reduce((text, secret) => text.replaceAll(JSON.stringify(secret).slice(1, -1), REDACTED), line)
      .replace(TOKEN_IN_URL, `$1${REDACTED}`);
  return pino({ level, base: null, serializers: { error: describeError }, hooks: { streamWrite: redact } }, destination ?? pino.destination(1));
}

/** Lets NestJS write its own messages through the same redacting logger. */
export class FrameworkLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}
  log(message: unknown) {
    this.logger.debug({ framework: true }, String(message));
  }
  warn(message: unknown) {
    this.logger.warn({ framework: true }, String(message));
  }
  error(message: unknown, stack?: unknown) {
    this.logger.error({ framework: true, stack }, String(message));
  }
}
