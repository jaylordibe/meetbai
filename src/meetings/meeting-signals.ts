import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import type { MediaChannel } from '../transport/media-channel.js';

export interface SpeechSignal {
  occurrenceId: string;
  participantId: string;
  displayName: string;
  speaking: boolean;
  at: Date;
}

interface Signals {
  stateChanged: [occurrenceId: string];
  participantsChanged: [occurrenceId: string];
  speech: [SpeechSignal];
  mediaConnected: [occurrenceId: string, media: MediaChannel];
  chat: [occurrenceId: string, displayName: string, text: string];
}

/** In-process notifications, sent only after the change they describe is committed. */
@Injectable()
export class MeetingSignals extends EventEmitter<Signals> {}
