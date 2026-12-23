import { expect, it } from 'vitest';
import { createLogger } from './logger.js';

function capture(secrets: string[], write: (logger: ReturnType<typeof createLogger>) => void): string {
  const lines: string[] = [];
  write(createLogger('info', secrets, { write: (line: string) => void lines.push(line) }));
  return lines.join('');
}

it('removes a secret wherever it appears', () => {
  const output = capture(['sk-"quoted"', 'plain-secret'], (logger) => {
    logger.error({ error: new Error('refused: sk-"quoted"'), nested: { header: 'Token plain-secret' } }, 'plain-secret');
  });
  expect(output).toContain('[redacted]');
  expect(output).not.toContain('plain-secret');
  expect(output).not.toContain('quoted');
});

it('removes page tokens from URLs', () => {
  const output = capture([], (logger) => logger.info('GET /agent/media?token=abc_DEF-123'));
  expect(output).toContain('token=[redacted]');
  expect(output).not.toContain('abc_DEF-123');
});

it('records what went wrong, without the row a database error carries', () => {
  const lines: string[] = [];
  const logger = createLogger('info', [], { write: (line) => void lines.push(line) });
  const error = Object.assign(new Error('violates check constraint'), {
    code: '23514',
    detail: 'Failing row contains (what someone said)',
  });
  logger.warn({ error }, 'Could not store');
  expect(lines[0]).toContain('violates check constraint');
  expect(lines[0]).toContain('23514');
  expect(lines[0]).not.toContain('what someone said');
});
