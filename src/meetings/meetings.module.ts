import { Global, Module } from '@nestjs/common';
import { MeetingSignals } from './meeting-signals.js';
import { Occurrences } from './occurrences.js';
import { TransportEvents } from './transport-events.js';

@Global()
@Module({
  providers: [MeetingSignals, Occurrences, TransportEvents],
  exports: [MeetingSignals, Occurrences, TransportEvents],
})
export class MeetingsModule {}
