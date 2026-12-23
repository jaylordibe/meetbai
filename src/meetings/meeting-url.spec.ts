import { expect, it } from 'vitest';
import { InvalidMeetingUrlError, normalizeMeetingUrl } from './meeting-url.js';

it('keeps only the room code', () => {
  expect(normalizeMeetingUrl(' https://meet.google.com/abc-defg-hij?authuser=1#x ')).toBe('https://meet.google.com/abc-defg-hij');
});

it.each([
  'http://meet.google.com/abc-defg-hij',
  'https://meet.google.com.evil.test/abc-defg-hij',
  'https://user@meet.google.com/abc-defg-hij',
  'https://meet.google.com:8443/abc-defg-hij',
  'https://evil.test/https://meet.google.com/abc-defg-hij',
  'https://meet.google.com/lookup/abc',
  'https://169.254.169.254/latest/meta-data',
  'not a url',
])('rejects %s', (url) => {
  expect(() => normalizeMeetingUrl(url)).toThrow(InvalidMeetingUrlError);
});
