import type { WebSocket } from 'ws';
import { z } from 'zod';
import { type AgentPresence, BYTES_PER_MILLISECOND, type MediaChannel, type MediaChannelEvents } from '../media-channel.js';

const STOP_TIMEOUT_MILLISECONDS = 1_000;

const pageMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('finished') }),
  z.object({ type: z.literal('stopped'), heardMilliseconds: z.number().min(0) }),
]);

/** The room's audio, carried by the agent page over one WebSocket. */
export class WebMediaChannel implements MediaChannel {
  private events: MediaChannelEvents | undefined;
  private sentBytes = 0;
  private startedAt = 0;
  private reportStopped: ((heardMilliseconds: number) => void) | undefined;

  constructor(private readonly socket: WebSocket) {
    socket.on('message', (message: Buffer, isBinary) => {
      if (isBinary) this.events?.audio(message);
      else this.onPageMessage(message.toString('utf8'));
    });
    socket.once('close', () => {
      this.reportStopped?.(this.estimateHeard());
      this.events?.closed();
    });
  }

  listen(events: MediaChannelEvents): void {
    this.events = events;
    // The page may have gone away while this connection waited for the meeting to admit us.
    if (this.socket.readyState > this.socket.OPEN) setImmediate(() => events.closed());
  }

  startUtterance(): void {
    this.sentBytes = 0;
    this.startedAt = Date.now();
    this.send({ type: 'start' });
  }

  play(samples: Buffer): void {
    this.sentBytes += samples.length;
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(samples, { binary: true });
  }

  endUtterance(): void {
    this.send({ type: 'end' });
  }

  stopPlayback(): Promise<number> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.reportStopped?.(this.estimateHeard()), STOP_TIMEOUT_MILLISECONDS);
      this.reportStopped = (heardMilliseconds) => {
        clearTimeout(timer);
        this.reportStopped = undefined;
        // The page can never have played more than it was sent.
        resolve(Math.min(Math.round(heardMilliseconds), Math.floor(this.sentBytes / BYTES_PER_MILLISECOND)));
      };
      this.send({ type: 'stop' });
    });
  }

  showPresence(presence: AgentPresence): void {
    this.send({ type: 'presence', presence });
  }

  close(): void {
    this.events = undefined;
    this.socket.close(1000);
  }

  private estimateHeard(): number {
    return Math.min(Date.now() - this.startedAt, this.sentBytes / BYTES_PER_MILLISECOND);
  }

  private send(message: Record<string, unknown>): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private onPageMessage(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const message = pageMessageSchema.safeParse(parsed);
    if (!message.success) return;
    if (message.data.type === 'finished') this.events?.playbackFinished();
    else this.reportStopped?.(message.data.heardMilliseconds);
  }
}
