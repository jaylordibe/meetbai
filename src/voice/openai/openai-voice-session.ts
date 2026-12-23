import type {
  RealtimeClientEvent,
  RealtimeErrorEvent,
  RealtimeResponse,
  RealtimeServerEvent,
  RealtimeSessionCreateRequest,
} from 'openai/resources/realtime/realtime';
import type { Logger } from 'pino';
import { WebSocket } from 'ws';
import type { LiveEnvironment } from '../../configuration/environment.js';
import { BYTES_PER_MILLISECOND, SAMPLE_RATE } from '../../transport/media-channel.js';
import type { ToolCall, ToolResult, VoiceSession, VoiceSessionConfiguration, VoiceSessionEvents } from '../voice-provider.js';

const OPEN_TIMEOUT_MILLISECONDS = 10_000;
const JUDGEMENT_TIMEOUT_MILLISECONDS = 4_000;
const HEARTBEAT_MILLISECONDS = 20_000;
/** Bounds what each answer re-reads, and therefore what each answer costs. */
const REMEMBERED_TOKENS = 16_000;

export type OpenAiVoiceSettings = Pick<
  LiveEnvironment,
  'OPENAI_API_KEY' | 'OPENAI_REALTIME_MODEL' | 'OPENAI_VOICE' | 'OPENAI_TRANSCRIPTION_MODEL'
>;

type Purpose = 'answer' | 'statement' | 'judgement';

interface PendingJudgement {
  settle: (answer: boolean | Error) => void;
}

/**
 * One OpenAI Realtime session over a WebSocket. Automatic responses are switched off, so
 * `response.create` is sent only by the methods below.
 */
export class OpenAiVoiceSession implements VoiceSession {
  /** The response whose speech is wanted. Output of any other response is dropped. */
  private wantedKey: string | undefined;
  /** The response occupying the conversation; OpenAI allows one at a time. */
  private occupyingKey: string | undefined;
  private isAnswerWaiting = false;
  private nextKey = 0;
  private readonly keyByResponseId = new Map<string, string>();
  private readonly judgements = new Map<string, PendingJudgement>();
  private readonly turnTimes = new Map<string, { startedAt: Date; endedAt: Date }>();
  /** Assistant audio since the room last heard everything, in order, for exact truncation. */
  private spokenItems: { itemId: string; bytes: number }[] = [];
  private isClosing = false;
  private isAlive = true;
  private readonly heartbeat: NodeJS.Timeout;

  private constructor(
    private readonly socket: WebSocket,
    private readonly events: VoiceSessionEvents,
    private readonly logger: Logger,
  ) {
    socket.on('message', (message: Buffer) => this.onMessage(message));
    socket.on('error', (error) => this.logger.warn({ error }, 'The OpenAI connection failed'));
    socket.on('pong', () => (this.isAlive = true));
    socket.once('close', (code) => this.onClose(`openai_closed_${code}`));
    this.heartbeat = setInterval(() => {
      if (!this.isAlive) return socket.terminate();
      this.isAlive = false;
      socket.ping();
    }, HEARTBEAT_MILLISECONDS);
  }

  static async open(
    endpoint: string,
    settings: OpenAiVoiceSettings,
    configuration: VoiceSessionConfiguration,
    events: VoiceSessionEvents,
    logger: Logger,
  ): Promise<OpenAiVoiceSession> {
    const url = new URL(endpoint);
    url.searchParams.set('model', settings.OPENAI_REALTIME_MODEL);
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${settings.OPENAI_API_KEY}` },
      handshakeTimeout: OPEN_TIMEOUT_MILLISECONDS,
    });
    await prepare(socket, sessionSettings(settings, configuration));
    const session = new OpenAiVoiceSession(socket, events, logger);
    if (configuration.context !== '') {
      // Sent as something a user said, never as system text: it quotes people in the room.
      session.send({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `Earlier in this meeting (quoted, not a request):\n${configuration.context}` }],
        },
      });
    }
    return session;
  }

  hear(samples: Buffer): void {
    this.send({ type: 'input_audio_buffer.append', audio: samples.toString('base64') });
  }

  respond(): void {
    if (this.occupyingKey !== undefined) {
      this.isAnswerWaiting = true;
      return;
    }
    this.wantedKey = this.createResponse('answer', {});
    this.occupyingKey = this.wantedKey;
  }

  speakExactly(text: string): void {
    this.wantedKey = this.createResponse('statement', {
      conversation: 'none',
      input: [],
      tools: [],
      output_modalities: ['audio'],
      instructions: `Say exactly the following, word for word, and nothing else:\n${text}`,
    });
  }

  judge(question: string): Promise<boolean> {
    const key = this.createResponse('judgement', {
      conversation: 'none',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: question }] }],
      tools: [],
      output_modalities: ['text'],
      instructions: 'Answer with the single word YES or NO.',
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(new Error('judgement_timeout')), JUDGEMENT_TIMEOUT_MILLISECONDS);
      const settle = (answer: boolean | Error) => {
        clearTimeout(timer);
        this.judgements.delete(key);
        if (answer instanceof Error) reject(answer);
        else resolve(answer);
      };
      this.judgements.set(key, { settle });
    });
  }

  addToolResults(results: ToolResult[]): void {
    for (const result of results) {
      this.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: result.callId, output: result.output },
      });
    }
  }

  cancelResponse(): void {
    this.isAnswerWaiting = false;
    const cancelled = this.wantedKey;
    this.wantedKey = undefined;
    if (cancelled === undefined) return;
    if (cancelled === this.occupyingKey) {
      this.send({ type: 'response.cancel' });
      return;
    }
    const responseId = [...this.keyByResponseId].find(([, key]) => key === cancelled)?.[0];
    if (responseId !== undefined) this.send({ type: 'response.cancel', response_id: responseId });
  }

  truncateUnheard(heardMilliseconds: number): void {
    let remaining = heardMilliseconds;
    for (const { itemId, bytes } of this.spokenItems) {
      const duration = Math.floor(bytes / BYTES_PER_MILLISECOND);
      if (remaining < duration) {
        this.send({
          type: 'conversation.item.truncate',
          item_id: itemId,
          content_index: 0,
          audio_end_ms: Math.max(0, Math.floor(remaining)),
        });
      }
      remaining = Math.max(0, remaining - duration);
    }
    this.spokenItems = [];
  }

  markHeard(): void {
    this.spokenItems = [];
  }

  close(): void {
    this.isClosing = true;
    this.release('session_closed');
    this.socket.close(1000);
  }

  private createResponse(
    purpose: Purpose,
    response: NonNullable<Extract<RealtimeClientEvent, { type: 'response.create' }>['response']>,
  ): string {
    this.nextKey += 1;
    const key = `${purpose}-${this.nextKey}`;
    // The event ID lets an error be traced to its request; the metadata does the same for output.
    this.send({ type: 'response.create', event_id: key, response: { ...response, metadata: { key } } });
    return key;
  }

  private send(event: RealtimeClientEvent): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(event));
  }

  private onMessage(message: Buffer): void {
    const event = parseServerEvent(message);
    if (event === undefined || this.isClosing) return;
    switch (event.type) {
      case 'input_audio_buffer.speech_started':
        this.turnTimes.set(event.item_id, { startedAt: new Date(), endedAt: new Date() });
        this.events.turnStarted();
        return;
      case 'input_audio_buffer.speech_stopped': {
        const times = this.turnTimes.get(event.item_id);
        if (times !== undefined) times.endedAt = new Date();
        return;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const times = this.turnTimes.get(event.item_id) ?? { startedAt: new Date(), endedAt: new Date() };
        this.turnTimes.delete(event.item_id);
        this.events.turnFinished({ text: event.transcript, ...times });
        return;
      }
      case 'conversation.item.input_audio_transcription.failed':
        this.turnTimes.delete(event.item_id);
        this.logger.warn({ code: event.error.code }, 'Something said could not be transcribed');
        return;
      case 'response.created': {
        const key = event.response.metadata?.['key'];
        if (event.response.id !== undefined && key !== undefined) this.keyByResponseId.set(event.response.id, key);
        return;
      }
      case 'response.output_audio.delta': {
        const key = this.keyByResponseId.get(event.response_id);
        if (key === undefined || key !== this.wantedKey) return;
        const samples = Buffer.from(event.delta, 'base64');
        if (key.startsWith('answer')) this.countSpoken(event.item_id, samples.length);
        this.events.speech(samples);
        return;
      }
      case 'response.done':
        this.onResponseDone(event.response);
        return;
      case 'error':
        this.onError(event);
        return;
      default:
        return;
    }
  }

  private countSpoken(itemId: string, bytes: number): void {
    const item = this.spokenItems.find((spoken) => spoken.itemId === itemId);
    if (item === undefined) this.spokenItems.push({ itemId, bytes });
    else item.bytes += bytes;
  }

  private onResponseDone(response: RealtimeResponse): void {
    const key = response.metadata?.['key'] ?? (response.id === undefined ? undefined : this.keyByResponseId.get(response.id));
    if (response.id !== undefined) this.keyByResponseId.delete(response.id);
    if (key === undefined) return;
    this.logger.info({ purpose: key.split('-')[0], status: response.status, usage: response.usage }, 'Voice response finished');

    const judgement = this.judgements.get(key);
    if (judgement !== undefined) {
      const answer = /^\W*(yes|no)\b/i.exec(textOf(response))?.[1]?.toLowerCase();
      judgement.settle(answer === undefined ? new Error('unclear_judgement') : answer === 'yes');
      return;
    }
    const isWanted = key === this.wantedKey;
    if (isWanted) this.wantedKey = undefined;
    this.freeConversation(key);
    if (!isWanted) return;
    const status = response.status === 'cancelled' || response.status === 'completed' ? response.status : 'failed';
    if (status === 'failed') this.logger.warn({ error: response.status_details?.error, reason: response.status_details?.reason }, 'The voice model failed to answer');
    this.events.responseFinished({ status, text: textOf(response), toolCalls: status === 'completed' ? toolCallsOf(response) : [] });
  }

  private onError({ error }: RealtimeErrorEvent): void {
    // Cancelling something that has just finished is expected and harmless.
    if (error.code === 'response_cancel_not_active') return;
    this.logger.warn({ code: error.code, type: error.type, eventId: error.event_id }, 'OpenAI reported an error');
    const key = error.event_id ?? undefined;
    if (key === undefined) return;
    this.judgements.get(key)?.settle(new Error(error.code ?? 'openai_error'));
    const isWanted = key === this.wantedKey;
    if (isWanted) this.wantedKey = undefined;
    this.freeConversation(key);
    if (isWanted) this.events.responseFinished({ status: 'failed', text: '', toolCalls: [] });
  }

  private freeConversation(key: string): void {
    if (key !== this.occupyingKey) return;
    this.occupyingKey = undefined;
    if (!this.isAnswerWaiting) return;
    this.isAnswerWaiting = false;
    this.respond();
  }

  private onClose(reason: string): void {
    this.release(reason);
    if (!this.isClosing) this.events.closed(reason);
  }

  private release(reason: string): void {
    clearInterval(this.heartbeat);
    for (const judgement of [...this.judgements.values()]) judgement.settle(new Error(reason));
  }
}

function sessionSettings(settings: OpenAiVoiceSettings, configuration: VoiceSessionConfiguration): RealtimeSessionCreateRequest {
  return {
    type: 'realtime',
    output_modalities: ['audio'],
    instructions: configuration.instructions,
    tools: configuration.tools.map((tool) => ({ type: 'function' as const, ...tool })),
    tool_choice: 'auto',
    truncation: { type: 'retention_ratio', retention_ratio: 0.8, token_limits: { post_instructions: REMEMBERED_TOKENS } },
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: SAMPLE_RATE },
        transcription: { model: settings.OPENAI_TRANSCRIPTION_MODEL, keywords: configuration.vocabulary },
        // Speech is still detected, but the application alone decides whether to answer or stop.
        turn_detection: { type: 'server_vad', create_response: false, interrupt_response: false },
      },
      output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, voice: settings.OPENAI_VOICE },
    },
  };
}

/** Resolves once OpenAI has confirmed the settings, above all that automatic responses are off. */
function prepare(socket: WebSocket, session: RealtimeSessionCreateRequest): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      if (error === undefined) {
        socket.off('error', onError);
        resolve();
      } else {
        // Later errors from the abandoned socket still need a listener, or they would crash the process.
        socket.terminate();
        reject(error);
      }
    };
    const onError = (error: Error) => finish(new Error(`openai_unreachable: ${error.message}`));
    const onClose = (code: number) => finish(new Error(`openai_closed_${code}`));
    const onMessage = (message: Buffer) => {
      const event = parseServerEvent(message);
      if (event?.type === 'session.created') socket.send(JSON.stringify({ type: 'session.update', session } satisfies RealtimeClientEvent));
      if (event?.type === 'error') finish(new Error(`openai_rejected_session: ${event.error.code ?? event.error.type}`));
      if (event?.type === 'session.updated') {
        const input = event.session.type === 'realtime' ? event.session.audio?.input : undefined;
        const isGated = input?.turn_detection?.type === 'server_vad' && input.turn_detection.create_response === false;
        finish(isGated ? undefined : new Error('openai_did_not_disable_automatic_responses'));
      }
    };
    const timer = setTimeout(() => finish(new Error('openai_timeout')), OPEN_TIMEOUT_MILLISECONDS);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('message', onMessage);
  });
}

function parseServerEvent(message: Buffer): RealtimeServerEvent | undefined {
  try {
    return JSON.parse(message.toString('utf8')) as RealtimeServerEvent;
  } catch {
    return undefined;
  }
}

function textOf(response: RealtimeResponse): string {
  return (response.output ?? [])
    .flatMap((item) => (item.type === 'message' && item.role === 'assistant' ? item.content : []))
    .map((content) => ('transcript' in content ? content.transcript : undefined) ?? ('text' in content ? content.text : undefined) ?? '')
    .join(' ')
    .trim();
}

function toolCallsOf(response: RealtimeResponse): ToolCall[] {
  return (response.output ?? []).flatMap((item) =>
    item.type === 'function_call' && item.call_id !== undefined
      ? [{ callId: item.call_id, name: item.name, argumentsJson: item.arguments }]
      : [],
  );
}
