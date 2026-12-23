import { expect, it } from 'vitest';
import { SpeakerTimeline } from './speaker-timeline.js';

const at = (second: number) => new Date(second * 1000);

it('names the participant who spoke for most of the turn', () => {
  const timeline = new SpeakerTimeline();
  timeline.record('1', 'Ana', true, at(10));
  timeline.record('2', 'Ben', true, at(14));
  timeline.record('2', 'Ben', false, at(15));
  timeline.record('1', 'Ana', false, at(20));
  expect(timeline.speakerDuring(at(10), at(20))).toBe('Ana');
});

it('leaves the speaker unknown when two people talk over each other', () => {
  const timeline = new SpeakerTimeline();
  timeline.record('1', 'Ana', true, at(10));
  timeline.record('2', 'Ben', true, at(12));
  expect(timeline.speakerDuring(at(10), at(20))).toBeUndefined();
});

it('leaves the speaker unknown when nobody was shown speaking', () => {
  expect(new SpeakerTimeline().speakerDuring(at(0), at(5))).toBeUndefined();
});
