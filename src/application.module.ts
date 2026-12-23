import { type DynamicModule, Module } from '@nestjs/common';
import type { Logger } from 'pino';
import { ExtractionModule } from './accountability/accountability.module.js';
import { AuthorizationModule } from './authorization/authorization.module.js';
import { ConfigurationModule } from './configuration/configuration.module.js';
import type { Environment } from './configuration/environment.js';
import { ConversationModule } from './conversation/conversation.module.js';
import { DatabaseModule } from './database/database.module.js';
import { RetentionModule } from './knowledge/knowledge.module.js';
import { MeetingOrchestrator } from './meetings/meeting-orchestrator.js';
import { MeetingsModule } from './meetings/meetings.module.js';
import { ObservabilityModule } from './observability/observability.module.js';
import { TransportModule } from './transport/transport.module.js';

@Module({})
export class ApplicationModule {
  static with(environment: Environment, logger: Logger): DynamicModule {
    return {
      module: ApplicationModule,
      imports: [
        ConfigurationModule.with(environment),
        ObservabilityModule.with(logger),
        DatabaseModule,
        AuthorizationModule,
        MeetingsModule,
        TransportModule.for(environment.MODE),
        ConversationModule,
        ExtractionModule,
        RetentionModule,
      ],
      providers: [MeetingOrchestrator],
    };
  }
}
