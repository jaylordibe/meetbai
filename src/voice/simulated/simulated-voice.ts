import { Injectable } from '@nestjs/common';
import { decodeSpeech, encodeSpeech } from '../../transport/simulated/simulated-room.js';
import {
  type ToolResult,
  VoiceProvider,
  type VoiceSession,
  type VoiceSessionConfiguration,
  type VoiceSessionEvents,
} from '../voice-provider.js';

const MILLISECONDS_PER_WORD = 300;

interface EvidenceLine {
  source?: string;
  date?: string;
  speaker?: string | null;
  text?: string;
  description?: string;
  statement?: string;
  owner?: string | null;
  due?: string | null;
  status?: string;
}

/** Deterministic stand-in for a voice model. It reads tool results back; it does not reason. */
@Injectable()
export class SimulatedVoice extends VoiceProvider {
  readonly processorName = 'a local simulation';

  connect(configuration: VoiceSessionConfiguration, events: VoiceSessionEvents): Promise<VoiceSession> {
    return Promise.resolve(new SimulatedVoiceSession(configuration, events));
  }
}

class SimulatedVoiceSession implements VoiceSession {
  private latestRequest: string;
  private results: ToolResult[] | undefined;
  private response = 0;
  private calls = 0;

  constructor(
    private readonly configuration: VoiceSessionConfiguration,
    private readonly events: VoiceSessionEvents,
  ) {
    this.latestRequest = configuration.context.split('\n').at(-1) ?? '';
  }

  hear(samples: Buffer): void {
    const text = decodeSpeech(samples);
    const startedAt = new Date();
    // Words take time to say, and a speaker is recognized by overlapping in time.
    const endedAt = new Date(startedAt.getTime() + text.split(' ').length * MILLISECONDS_PER_WORD);
    this.latestRequest = text;
    this.events.turnStarted();
    setImmediate(() => this.events.turnFinished({ text, startedAt, endedAt }));
  }

  respond(): void {
    const tool = this.results === undefined ? this.chooseTool() : undefined;
    if (tool !== undefined) {
      this.calls += 1;
      const callId = `call-${this.calls}`;
      this.finish('', [{ callId, name: tool.name, argumentsJson: JSON.stringify(tool.arguments) }]);
      return;
    }
    const answer = this.results === undefined ? 'I can hear you, but I have nothing to look that up in.' : describe(this.results);
    this.results = undefined;
    this.finish(answer, []);
  }

  speakExactly(text: string): void {
    this.finish(text, []);
  }

  judge(question: string): Promise<boolean> {
    const line = question.slice(question.lastIndexOf('LINE: ') + 'LINE: '.length);
    if (question.includes('LAST LINE: ')) return Promise.resolve(/\?"$/.test(line));
    return Promise.resolve(/^"i (?:really )?(?:do not|don't) want to be recorded/i.test(line));
  }

  addToolResults(results: ToolResult[]): void {
    this.results = results;
  }

  cancelResponse(): void {
    this.response += 1;
    this.results = undefined;
  }

  truncateUnheard(): void {}
  markHeard(): void {}
  close(): void {
    this.response += 1;
  }

  private finish(text: string, toolCalls: { callId: string; name: string; argumentsJson: string }[]): void {
    this.response += 1;
    const response = this.response;
    setImmediate(() => {
      if (response !== this.response) return;
      if (text !== '') this.events.speech(encodeSpeech(text));
      this.events.responseFinished({ status: 'completed', text, toolCalls });
    });
  }

  private chooseTool(): { name: string; arguments: Record<string, unknown> } | undefined {
    const available = new Set(this.configuration.tools.map((tool) => tool.name));
    const request = this.latestRequest.toLowerCase();
    if (available.has('list_commitments') && /commit|promis|open|owe/.test(request)) return { name: 'list_commitments', arguments: {} };
    if (available.has('list_decisions') && /deci/.test(request)) return { name: 'list_decisions', arguments: {} };
    if (available.has('search_history')) return { name: 'search_history', arguments: { query: this.latestRequest } };
    return undefined;
  }
}

function describe(results: ToolResult[]): string {
  const lines = results.flatMap((result) => (JSON.parse(result.output) as { results?: EvidenceLine[] }).results ?? []);
  if (lines.length === 0) return 'I found nothing about that in what this meeting may use.';
  return lines
    .slice(0, 3)
    .map((line) => {
      const said = line.description ?? line.statement ?? line.text ?? '';
      const owner = line.description === undefined ? '' : `, owner ${line.owner ?? 'not stated'}, due ${line.due ?? 'not stated'}`;
      const status = line.status === undefined ? '' : ` (${line.status})`;
      return `From ${line.source} on ${line.date}: ${said}${owner}${status}.`;
    })
    .join(' ');
}
