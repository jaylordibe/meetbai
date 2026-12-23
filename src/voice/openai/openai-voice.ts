import type { Logger } from 'pino';
import { VoiceProvider, type VoiceSession, type VoiceSessionConfiguration, type VoiceSessionEvents } from '../voice-provider.js';
import { OpenAiVoiceSession, type OpenAiVoiceSettings } from './openai-voice-session.js';

const DEFAULT_ENDPOINT = 'wss://api.openai.com/v1/realtime';

export class OpenAiVoice extends VoiceProvider {
  readonly processorName = 'OpenAI';

  constructor(
    private readonly settings: OpenAiVoiceSettings,
    private readonly logger: Logger,
    private readonly endpoint = DEFAULT_ENDPOINT,
  ) {
    super();
  }

  connect(configuration: VoiceSessionConfiguration, events: VoiceSessionEvents): Promise<VoiceSession> {
    return OpenAiVoiceSession.open(this.endpoint, this.settings, configuration, events, this.logger);
  }
}
