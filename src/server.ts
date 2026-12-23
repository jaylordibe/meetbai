import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Logger } from 'pino';
import { ApplicationModule } from './application.module.js';
import type { Environment } from './configuration/environment.js';
import { FrameworkLogger } from './observability/logger.js';

export async function createServer(environment: Environment, logger: Logger): Promise<NestExpressApplication> {
  const application = await NestFactory.create<NestExpressApplication>(ApplicationModule.with(environment, logger), {
    rawBody: true,
    logger: new FrameworkLogger(logger),
    abortOnError: false,
  });
  application.disable('x-powered-by');
  return application;
}
