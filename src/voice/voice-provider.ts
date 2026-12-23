export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  callId: string;
  name: string;
  /** Exactly what the model wrote. Untrusted until parsed and validated. */
  argumentsJson: string;
}

export interface SpokenTurn {
  text: string;
  startedAt: Date;
  endedAt: Date;
}

export interface VoiceSessionConfiguration {
  instructions: string;
  tools: ToolDefinition[];
  /** Words the transcription is likely to mishear, above all the agent's name: it answers only when called. */
  vocabulary: string[];
  /** Bounded background carried over from an earlier session. */
  context: string;
}

export interface VoiceSessionEvents {
  /** Someone in the room began to speak. */
  turnStarted: () => void;
  /** They finished, and what they said is known. */
  turnFinished: (turn: SpokenTurn) => void;
  speech: (samples: Buffer) => void;
  responseFinished: (outcome: ResponseOutcome) => void;
  closed: (reason: string) => void;
}

export interface ResponseOutcome {
  status: 'completed' | 'cancelled' | 'failed';
  text: string;
  toolCalls: ToolCall[];
}

export interface ToolResult {
  callId: string;
  output: string;
}

/**
 * One connection to a voice model. It never speaks on its own: only `respond` and
 * `speakExactly` produce speech, and only the application calls them.
 */
export interface VoiceSession {
  hear(samples: Buffer): void;
  respond(): void;
  speakExactly(text: string): void;
  /** A yes/no question answered outside the conversation. Rejects when no clear answer arrives. */
  judge(question: string): Promise<boolean>;
  addToolResults(results: ToolResult[]): void;
  /** Stops generating. No further speech from the cancelled response is delivered. */
  cancelResponse(): void;
  /** Removes the part of the last spoken answer the room never heard from the model's history. */
  truncateUnheard(heardMilliseconds: number): void;
  /** Everything spoken so far was heard in full. */
  markHeard(): void;
  close(): void;
}

export abstract class VoiceProvider {
  /** Named to participants in the disclosure. */
  abstract readonly processorName: string;
  abstract connect(configuration: VoiceSessionConfiguration, events: VoiceSessionEvents): Promise<VoiceSession>;
}
