import { expect, it } from 'vitest';
// @ts-expect-error -- plain JavaScript served to the browser as it is
import { PlaybackQueue } from '../../../public/agent/playback-queue.js';

interface Queue {
  add(samples: Int16Array): void;
  end(): void;
  stop(): number;
  fill(output: Float32Array): boolean;
}

it('is silent at once when stopped, and reports exactly what was played', () => {
  const queue = new (PlaybackQueue as new () => Queue)();
  queue.add(new Int16Array(100).fill(16_384));
  const block = new Float32Array(40);
  queue.fill(block);
  expect(block[39]).toBe(0.5);
  expect(queue.stop()).toBe(40);
  queue.fill(block);
  expect([...new Set(block)]).toEqual([0]);
});

it('reports the end only after the last sample', () => {
  const queue = new (PlaybackQueue as new () => Queue)();
  queue.add(new Int16Array(60).fill(1));
  queue.end();
  expect(queue.fill(new Float32Array(40))).toBe(false);
  expect(queue.fill(new Float32Array(40))).toBe(true);
});
