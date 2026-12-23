/** What the agent's tile shows to everyone in the meeting. */
export type AgentPresence = 'listening' | 'thinking' | 'speaking' | 'paused' | 'degraded' | 'leaving';

export interface MediaChannelEvents {
  audio: (samples: Buffer) => void;
  /** Everything sent so far has been heard in the room. */
  playbackFinished: () => void;
  closed: () => void;
}

/** Two-way audio with the room: 24 kHz mono signed 16-bit little-endian PCM in both directions. */
export interface MediaChannel {
  listen(events: MediaChannelEvents): void;
  startUtterance(): void;
  play(samples: Buffer): void;
  endUtterance(): void;
  /** Silences the room at once and reports how much of the current utterance was heard. */
  stopPlayback(): Promise<number>;
  showPresence(presence: AgentPresence): void;
  close(): void;
}

export const SAMPLE_RATE = 24_000;
export const BYTES_PER_MILLISECOND = (SAMPLE_RATE * 2) / 1000;
