import { type DynamicModule, Global, Module } from '@nestjs/common';
import type { Logger } from 'pino';
import { AuditTrail } from './audit-trail.js';
import { HealthController } from './health.controller.js';
import { LOGGER } from './logger.js';

@Global()
@Module({ controllers: [HealthController] })
export class ObservabilityModule {
  static with(logger: Logger): DynamicModule {
    return {
      module: ObservabilityModule,
      providers: [{ provide: LOGGER, useValue: logger }, AuditTrail],
      exports: [LOGGER, AuditTrail],
    };
  }
}
