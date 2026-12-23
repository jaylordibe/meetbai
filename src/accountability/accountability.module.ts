import { Module } from '@nestjs/common';
import { ENVIRONMENT } from '../configuration/configuration.module.js';
import type { Environment } from '../configuration/environment.js';
import { AccountabilityRecords } from './records.js';
import { ExtractionWorker } from './extraction-worker.js';
import { OpenAiExtractor } from './openai/openai-extractor.js';
import { RecordExtractor } from './record-extractor.js';
import { SimulatedExtractor } from './simulated/simulated-extractor.js';

@Module({ providers: [AccountabilityRecords], exports: [AccountabilityRecords] })
export class AccountabilityModule {}

/** Imported by the server only, so a terminal simulation never works through the backlog. */
@Module({
  providers: [
    ExtractionWorker,
    {
      provide: RecordExtractor,
      inject: [ENVIRONMENT],
      useFactory: (environment: Environment) =>
        environment.MODE === 'live' ? new OpenAiExtractor(environment) : new SimulatedExtractor(),
    },
  ],
})
export class ExtractionModule {}
