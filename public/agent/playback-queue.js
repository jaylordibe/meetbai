/** Holds speech waiting to be played and counts exactly how much of it has been. */
export class PlaybackQueue {
  #chunks = [];
  #offset = 0;
  #played = 0;
  #isEnding = false;

  start() {
    this.#chunks = [];
    this.#offset = 0;
    this.#played = 0;
    this.#isEnding = false;
  }

  /** @param {Int16Array} samples */
  add(samples) {
    this.#chunks.push(samples);
  }

  /** The utterance is complete; `fill` reports when its last sample has been handed over. */
  end() {
    this.#isEnding = true;
  }

  /** Drops everything unplayed and returns the number of samples that were played. */
  stop() {
    const played = this.#played;
    this.start();
    return played;
  }

  /**
   * Fills one output block, with silence where there is nothing to play.
   * @param {Float32Array} output
   * @returns {boolean} whether the utterance finished in this block
   */
  fill(output) {
    let index = 0;
    while (index < output.length && this.#chunks.length > 0) {
      const chunk = this.#chunks[0];
      while (index < output.length && this.#offset < chunk.length) {
        output[index] = chunk[this.#offset] / 32768;
        index += 1;
        this.#offset += 1;
        this.#played += 1;
      }
      if (this.#offset === chunk.length) {
        this.#chunks.shift();
        this.#offset = 0;
      }
    }
    output.fill(0, index);
    if (!this.#isEnding || this.#chunks.length > 0) return false;
    this.#isEnding = false;
    return true;
  }
}
