import { describe, expect, it } from 'vitest';
import { ResponseGate } from './response-gate.js';

const gate = new ResponseGate(['Aria', 'Arya']);

describe('ResponseGate', () => {
  it.each([
    'Aria, what did we commit to last week?',
    'Hey Aria what is still open?',
    'aria can you summarize the decisions',
    'What did Ben promise, Aria?',
    'Okay, Arya: who owns the rollout?',
    'Aria?',
    "Aria, I don't agree.",
    "I don't agree, Aria",
    'So Aria what is still open?',
    'Aria (AI), what is open?',
    '@Aria what is open?',
  ])('answers when spoken to: %s', (text) => {
    expect(gate.evaluate(text, false)).toBe('respond');
  });

  it.each([
    'What did we commit to last week?',
    'I will ship the importer by Friday.',
    'The variables are malarial.',
    'Can you check the staging build?',
    '',
  ])('never involves a model in ordinary conversation: %s', (text) => {
    expect(gate.evaluate(text, false)).toBe('ignore');
  });

  it.each([
    'Aria said the same thing yesterday.',
    'We should ask Aria about that later.',
    "Aria's answer was wrong.",
    'So Aria said the budget is fixed',
    'And Aria can take the notes',
    'Okay so Aria was wrong about that',
    'Thanks Aria.',
  ])(
    'treats talk about the agent as ambiguous: %s',
    (text) => {
      expect(gate.evaluate(text, false)).toBe('ask_if_addressed');
    },
  );

  it('treats a turn after an answer as a possible follow-up only', () => {
    expect(gate.evaluate('And who owns the second one?', true)).toBe('ask_if_addressed');
  });

  it.each([
    'Aria, stop recording.',
    'Aria, please stop listening',
    "Aria, I don't consent to this",
    'Aria, I do not want to be recorded',
    "Can you stop transcribing, Aria?",
    'Aria, I object to being recorded',
    'Aria stop recording',
    'aria stop recording please',
    'And Aria stop recording this meeting',
    '@Aria, stop recording',
    'Aria (AI), stop recording',
    'stop recording Aria',
    "Aria don't record me",
    'Aria, stop recording and leave',
    "Aria, stop recording. I'm serious.",
    'Aria, stop recording, this is private',
    'Aria, stop recording me, this is private',
    'Aria, stop recording - this is private',
    'Aria, I object',
    "Aria, I don't consent",
    "Aria, I don't agree to being recorded",
  ])('recognizes an objection made to the agent: %s', (text) => {
    expect(gate.evaluate(text, false)).toBe('object');
  });

  it.each([
    'Aria, when did we decide to stop recording the demo calls?',
    "I really don't want to be recorded.",
    'We should stop recording the podcast.',
    "Aria, don't listen to Bob, he is joking",
    "Aria, don't record that as a decision",
    "Aria, don't record that",
    "Aria, don't listen to that",
    "Aria, don't listen, he is joking",
    'Aria, I object to that price',
    "Aria, don't listen to me, I was joking",
    "Aria, don't process everything, just the summary",
    'Aria, I object, the deadline was Friday',
    'Aria, do not record it, just tell me the date',
    "I don't agree to this, Aria",
  ])('does not act on refusal words alone: %s', (text) => {
    expect(gate.evaluate(text, false)).toBe('ask_if_objection');
  });

  it.each(['Aria, leave the meeting.', 'Aria please leave', 'Could you leave the call now, Aria?'])(
    'recognizes a dismissal: %s',
    (text) => {
      expect(gate.evaluate(text, false)).toBe('dismiss');
    },
  );

  it('does not mistake other uses of "leave" for a dismissal', () => {
    expect(gate.evaluate('Aria, leave the due date as it is', false)).toBe('respond');
  });
});
