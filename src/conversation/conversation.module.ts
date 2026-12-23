import { Module } from '@nestjs/common';
import { KnowledgeModule } from '../knowledge/knowledge.module.js';
import { VoiceModule } from '../voice/voice.module.js';
import { LiveMeetings } from './live-meetings.js';

@Module({ imports: [KnowledgeModule, VoiceModule], providers: [LiveMeetings], exports: [LiveMeetings] })
export class ConversationModule {}
