import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { introduction, lateJoinerNotice, sessionInstructions } from './wording.js';

const identity = { agentName: 'Aria', organizationName: 'Example Org', retentionDays: 30, processorName: 'Recall.ai and OpenAI' };

it.each([
  ['the introduction', introduction, 'Example Org'],
  ['the notice for people who join late', lateJoinerNotice, 'AI participant'],
])('%s says what it is, who processes speech, how long text is kept and how to object', (_name, text, extra) => {
  for (const fact of ['Aria', 'AI participant', 'Recall.ai and OpenAI', '30 days', '"Aria, stop recording"', 'delete what', extra]) {
    expect(text(identity)).toContain(fact);
  }
  expect(text({ ...identity, retentionDays: 1 })).toContain('for 1 day,');
  expect(text({ ...identity, retentionDays: 0 })).toContain('I do not keep a transcript.');
});

it('shows on the tile that it is an AI and how to object', () => {
  const tile = readFileSync(new URL('../../public/agent/index.html', import.meta.url), 'utf8');
  expect(tile).toContain('AI participant');
  expect(tile).toContain('stop recording');
});

it('tells the model to answer about the past only from lookups, and never to fill gaps', () => {
  const instructions = sessionInstructions(identity, true, new Date());
  for (const rule of ['use a tool first', 'use search_history before you say that nothing was found', 'State only what the tool results support', 'Never supply an owner, a date or a completion']) {
    expect(instructions).toContain(rule);
  }
  expect(sessionInstructions(identity, false, new Date())).toContain('memory is paused');
});
