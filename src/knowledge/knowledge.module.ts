import { Module } from '@nestjs/common';
import { AccountabilityModule } from '../accountability/accountability.module.js';
import { MeetingTranscript } from './meeting-transcript.js';
import { MemoryTools } from './memory-tools.js';
import { Retention, RetentionSchedule } from './retention.js';

@Module({
  imports: [AccountabilityModule],
  providers: [MeetingTranscript, MemoryTools],
  exports: [MeetingTranscript, MemoryTools],
})
export class KnowledgeModule {}

/** Imported by the server only. */
@Module({ providers: [Retention, RetentionSchedule] })
export class RetentionModule {}
