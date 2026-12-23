import type { ToolDefinition } from '../voice/voice-provider.js';

export interface ToolOutcome {
  /** JSON given to the model. */
  output: string;
  /** Human-readable sources behind the output, for the meeting chat. */
  references: string[];
}

/** Everything the model may ask for in one meeting. Read-only, and authorized on every call. */
export interface ToolSet {
  readonly definitions: ToolDefinition[];
  run(name: string, argumentsJson: string): Promise<ToolOutcome>;
}
