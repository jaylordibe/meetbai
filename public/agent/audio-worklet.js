import { PlaybackQueue } from './playback-queue.js';

const SAMPLES_PER_MESSAGE = 960; // 40 ms at 24 kHz

class CaptureProcessor extends AudioWorkletProcessor {
  #samples = new Int16Array(SAMPLES_PER_MESSAGE);
  #count = 0;

  process([input]) {
    const channel = input?.[0];
    if (channel === undefined) return true;
    for (const value of channel) {
      this.#samples[this.#count] = Math.max(-1, Math.min(1, value)) * 32767;
      this.#count += 1;
      if (this.#count === SAMPLES_PER_MESSAGE) {
        this.port.postMessage(this.#samples.buffer, [this.#samples.buffer]);
        this.#samples = new Int16Array(SAMPLES_PER_MESSAGE);
        this.#count = 0;
      }
    }
    return true;
  }
}

class PlaybackProcessor extends AudioWorkletProcessor {
  #queue = new PlaybackQueue();

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) this.#queue.add(new Int16Array(data));
      else if (data === 'start') this.#queue.start();
      else if (data === 'end') this.#queue.end();
      else if (data === 'stop') this.port.postMessage({ stoppedAfterSamples: this.#queue.stop() });
    };
  }

  process(_inputs, [output]) {
    const [first, ...others] = output;
    if (this.#queue.fill(first)) this.port.postMessage({ finished: true });
    for (const channel of others) channel.set(first);
    return true;
  }
}

registerProcessor('capture', CaptureProcessor);
registerProcessor('playback', PlaybackProcessor);
