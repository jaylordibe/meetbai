import type { AgentPresence, MediaChannel, MediaChannelEvents } from '../media-channel.js';

/** In simulation, "audio" is the words themselves, so both simulated adapters agree without a codec. */
export const encodeSpeech = (text: string) => Buffer.from(text, 'utf8');
export const decodeSpeech = (samples: Buffer) => samples.toString('utf8');

/** A meeting room without a network: remembers what was heard and shown, and lets people talk. */
export class SimulatedRoom implements MediaChannel {
  readonly heard: string[] = [];
  readonly chat: string[] = [];
  readonly presences: AgentPresence[] = [];
  /** Lets a terminal show the meeting as it happens. */
  onOutput: (kind: 'voice' | 'chat', text: string) => void = () => undefined;
  /** Makes answers last until `finishPlayback`, as real speech does. */
  holdsPlayback = false;
  heardMilliseconds = 0;
  stoppedPlaybacks = 0;
  isClosed = false;
  private utterance: string[] | undefined;
  private events: MediaChannelEvents | undefined;

  listen(events: MediaChannelEvents): void {
    this.events = events;
  }

  say(text: string): void {
    this.events?.audio(encodeSpeech(text));
  }

  disconnect(): void {
    this.isClosed = true;
    this.events?.closed();
  }

  startUtterance(): void {
    this.utterance = [];
  }

  play(samples: Buffer): void {
    this.utterance?.push(decodeSpeech(samples));
  }

  endUtterance(): void {
    if (!this.holdsPlayback) setImmediate(() => this.finishPlayback());
  }

  finishPlayback(): void {
    if (this.utterance === undefined) return;
    const spoken = this.utterance.join('');
    this.heard.push(spoken);
    this.utterance = undefined;
    this.onOutput('voice', spoken);
    this.events?.playbackFinished();
  }

  receiveChat(message: string): void {
    this.chat.push(message);
    this.onOutput('chat', message);
  }

  stopPlayback(): Promise<number> {
    this.utterance = undefined;
    this.stoppedPlaybacks += 1;
    return Promise.resolve(this.heardMilliseconds);
  }

  showPresence(presence: AgentPresence): void {
    if (this.presences.at(-1) !== presence) this.presences.push(presence);
  }

  close(): void {
    this.isClosed = true;
    this.utterance = undefined;
  }
}
