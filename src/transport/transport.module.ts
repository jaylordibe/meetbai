import { type DynamicModule, Global, Module } from '@nestjs/common';
import { ENVIRONMENT } from '../configuration/configuration.module.js';
import type { Environment, LiveEnvironment } from '../configuration/environment.js';
import { MeetingTransport } from './meeting-transport.js';
import { RecallTransport } from './recall/recall-transport.js';
import { RecallWebhookController } from './recall/recall-webhook.controller.js';
import { SimulatedTransport } from './simulated/simulated-transport.js';
import { AgentPageController } from './webpage/agent-page.controller.js';
import { MediaGateway } from './webpage/media-gateway.js';

@Global()
@Module({})
export class TransportModule {
  /** Public endpoints exist only in live mode; a simulated server exposes nothing but health. */
  static for(mode: Environment['MODE']): DynamicModule {
    if (mode === 'simulated') {
      return {
        module: TransportModule,
        providers: [SimulatedTransport, { provide: MeetingTransport, useExisting: SimulatedTransport }],
        exports: [MeetingTransport, SimulatedTransport],
      };
    }
    return {
      module: TransportModule,
      controllers: [RecallWebhookController, AgentPageController],
      providers: [
        MediaGateway,
        {
          provide: MeetingTransport,
          inject: [ENVIRONMENT],
          useFactory: (environment: LiveEnvironment) => new RecallTransport(environment),
        },
      ],
      exports: [MeetingTransport],
    };
  }
}
