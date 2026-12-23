import { Module } from '@nestjs/common';
import type { Logger } from 'pino';
import { ENVIRONMENT } from '../configuration/configuration.module.js';
import type { Environment } from '../configuration/environment.js';
import { LOGGER } from '../observability/logger.js';
import { OpenAiVoice } from './openai/openai-voice.js';
import { SimulatedVoice } from './simulated/simulated-voice.js';
import { VoiceProvider } from './voice-provider.js';

@Module({
  providers: [
    {
      provide: VoiceProvider,
      inject: [ENVIRONMENT, LOGGER],
      useFactory: (environment: Environment, logger: Logger) =>
        environment.MODE === 'live' ? new OpenAiVoice(environment, logger) : new SimulatedVoice(),
    },
  ],
  exports: [VoiceProvider],
})
export class VoiceModule {}
