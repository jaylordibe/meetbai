import { expect, it } from 'vitest';
import { parseDocument } from './document-text.js';

it('reads speakers from a transcript and joins wrapped lines', () => {
  expect(parseDocument('Dana Reyes: We ship\r\non Friday.\n\nLee: Agreed: no more delays.', 'meeting_transcript')).toEqual([
    { speaker: 'Dana Reyes', body: 'We ship on Friday.' },
    { speaker: 'Lee', body: 'Agreed: no more delays.' },
  ]);
});

it('reads WebVTT with voice tags or named lines, joining broken cues', () => {
  const captions = `WEBVTT

1
00:00:01.000 --> 00:00:02.000
<v Dana>We ship on</v>

00:00:02.000 --> 00:00:03.000
<v Dana>Friday.</v>

00:00:04.000 --> 00:00:05.000
Lee: Good.`;
  expect(parseDocument(captions, 'meeting_transcript')).toEqual([
    { speaker: 'Dana', body: 'We ship on Friday.' },
    { speaker: 'Lee', body: 'Good.' },
  ]);
});

it('does not take a colon in a document for a speaker', () => {
  expect(parseDocument('Scope: billing only.\n\nSecond paragraph.', 'document')).toEqual([
    { speaker: null, body: 'Scope: billing only.' },
    { speaker: null, body: 'Second paragraph.' },
  ]);
});

it('splits long text without losing any of it', () => {
  const words = Array.from({ length: 900 }, (_, index) => `word${index}`).join(' ');
  const passages = parseDocument(words, 'document');
  expect(passages.length).toBeGreaterThan(1);
  expect(Math.max(...passages.map((passage) => passage.body.length))).toBeLessThanOrEqual(1500);
  expect(passages.map((passage) => passage.body).join(' ')).toBe(words);
  expect(parseDocument('x'.repeat(4000), 'document').map((passage) => passage.body).join('')).toHaveLength(4000);
});
