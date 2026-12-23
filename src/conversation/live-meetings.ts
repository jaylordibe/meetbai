import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from 'pino';
import { agentDisplayName, AudiencePolicy } from '../authorization/audience.js';
import { currentAccessVersion } from '../authorization/access-version.js';
import { normalizeDisplayName } from '../authorization/display-name.js';
import { ENVIRONMENT } from '../configuration/configuration.module.js';
import type { Environment } from '../configuration/environment.js';
import { Database } from '../database/database.js';
import { MeetingTranscript } from '../knowledge/meeting-transcript.js';
import { MemoryTools } from '../knowledge/memory-tools.js';
import { isFinished, isInRoom } from '../meetings/lifecycle.js';
import { MeetingSignals } from '../meetings/meeting-signals.js';
import { Occurrences } from '../meetings/occurrences.js';
import { LOGGER } from '../observability/logger.js';
import type { MediaChannel } from '../transport/media-channel.js';
import { MeetingTransport } from '../transport/meeting-transport.js';
import { VoiceProvider } from '../voice/voice-provider.js';
import { Conversation, type ConversationHost } from './conversation.js';
import { ResponseGate } from './response-gate.js';

const CHAT_ATTEMPTS = 5;
const AUDIO_EXPECTED_WITHIN_MILLISECONDS = 30_000;

/** Holds the running conversation of every meeting this server is in. */
@Injectable()
export class LiveMeetings implements OnApplicationBootstrap {
  private readonly conversations = new Map<string, Promise<Conversation>>();
  /** The room's audio can connect before the provider reports that we were admitted. */
  private readonly waitingMedia = new Map<string, MediaChannel>();

  constructor(
    @Inject(ENVIRONMENT) private readonly environment: Environment,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly database: Database,
    private readonly occurrences: Occurrences,
    private readonly signals: MeetingSignals,
    private readonly audience: AudiencePolicy,
    private readonly transcript: MeetingTranscript,
    private readonly memoryTools: MemoryTools,
    private readonly transport: MeetingTransport,
    private readonly voiceProvider: VoiceProvider,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const existing = (occurrenceId: string, use: (conversation: Conversation) => unknown) => {
      void this.conversations
        .get(occurrenceId)
        ?.then(use)
        .catch((error: unknown) => this.logger.error({ error, occurrenceId }, 'A meeting event could not be handled'));
    };
    this.signals.on('stateChanged', (occurrenceId) => void this.onStateChanged(occurrenceId));
    this.signals.on('mediaConnected', (occurrenceId, media) => {
      void this.attachMedia(occurrenceId, media).catch((error: unknown) => {
        this.logger.error({ error, occurrenceId }, 'Meeting audio could not be attached');
        media.close();
      });
    });
    this.signals.on('participantsChanged', (id) => existing(id, (conversation) => conversation.onParticipantsChanged()));
    this.signals.on('chat', (occurrenceId, displayName, text) => {
      void this.onChat(occurrenceId, displayName, text).catch((error: unknown) => {
        this.logger.error({ error, occurrenceId }, 'A chat message could not be handled');
      });
    });
    this.signals.on('speech', (signal) =>
      existing(signal.occurrenceId, (conversation) =>
        conversation.onSpeech(signal.participantId, signal.displayName, signal.speaking, signal.at),
      ),
    );
    // After a restart the agent may still be in the room, with its page about to reconnect.
    for (const occurrence of await this.occurrences.live(this.transport.name)) {
      if (occurrence.objected_at !== null) await this.occurrences.requestStop(occurrence.id);
      else if (isInRoom(occurrence.state)) this.expectAudio(occurrence.id);
    }
  }

  /** A message may be an objection, so a short database outage must not lose it. */
  private async onChat(occurrenceId: string, displayName: string, text: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        (await this.conversationForChat(occurrenceId))?.onChat(displayName, text);
        return;
      } catch (error) {
        if (attempt === CHAT_ATTEMPTS) throw error;
        await delay(attempt * 1_000, undefined, { ref: false });
      }
    }
  }

  /** People can object before the agent's audio has connected, and while it is leaving. */
  private async conversationForChat(occurrenceId: string): Promise<Conversation | undefined> {
    const existing = this.conversations.get(occurrenceId);
    if (existing !== undefined) return existing;
    const occurrence = await this.occurrences.find(occurrenceId);
    if (occurrence === undefined) return undefined;
    if (occurrence.state !== 'leaving' && !isFinished(occurrence.state)) return this.conversationFor(occurrenceId);
    const ended = new Conversation(await this.createHost(occurrenceId));
    ended.close();
    return ended;
  }

  private async attachMedia(occurrenceId: string, media: MediaChannel): Promise<void> {
    // Parked before the state is read: admission may be reported while it is being read.
    this.waitingMedia.get(occurrenceId)?.close();
    this.waitingMedia.set(occurrenceId, media);
    const occurrence = await this.occurrences.find(occurrenceId);
    if (occurrence !== undefined && occurrence.objected_at !== null) {
      // Someone objected and the server stopped before it had left. Nothing more may be heard.
      this.waitingMedia.delete(occurrenceId);
      media.close();
      await this.occurrences.requestStop(occurrenceId);
      return;
    }
    if (occurrence !== undefined && isInRoom(occurrence.state)) await this.connectWaitingMedia(occurrenceId);
  }

  private async connectWaitingMedia(occurrenceId: string): Promise<void> {
    const media = this.waitingMedia.get(occurrenceId);
    if (media === undefined) return;
    this.waitingMedia.delete(occurrenceId);
    const conversation = await this.conversationFor(occurrenceId);
    await conversation.attachMedia(media);
  }

  private async onStateChanged(occurrenceId: string): Promise<void> {
    try {
      const occurrence = await this.occurrences.find(occurrenceId);
      if (occurrence === undefined) return;
      if (isInRoom(occurrence.state)) {
        if (occurrence.state === 'active') this.expectAudio(occurrenceId);
        await this.connectWaitingMedia(occurrenceId);
      } else if (['leaving', 'ended', 'failed'].includes(occurrence.state)) {
        this.waitingMedia.get(occurrenceId)?.close();
        this.waitingMedia.delete(occurrenceId);
        const conversation = await this.conversations.get(occurrenceId);
        this.conversations.delete(occurrenceId);
        conversation?.close();
      }
    } catch (error) {
      this.logger.error({ error, occurrenceId }, 'A meeting state change could not be handled');
    }
  }

  /** In the room but without audio, the agent can neither hear nor speak. Say so instead of sitting there. */
  private expectAudio(occurrenceId: string): void {
    setTimeout(() => {
      void (async () => {
        const conversation = await this.conversations.get(occurrenceId);
        if (conversation?.hasMedia !== true) await this.occurrences.apply(occurrenceId, 'degraded', 'audio_never_connected');
      })().catch((error: unknown) => this.logger.error({ error, occurrenceId }, 'Missing audio could not be recorded'));
    }, AUDIO_EXPECTED_WITHIN_MILLISECONDS).unref();
  }

  private conversationFor(occurrenceId: string): Promise<Conversation> {
    let conversation = this.conversations.get(occurrenceId);
    if (conversation === undefined) {
      conversation = this.createHost(occurrenceId).then((host) => new Conversation(host));
      this.conversations.set(occurrenceId, conversation);
      conversation.catch(() => this.conversations.delete(occurrenceId));
    }
    return conversation;
  }

  async createHost(occurrenceId: string): Promise<ConversationHost> {
    const { database, environment, occurrences, transcript } = this;
    const { series_id: seriesId, announced_retention_days: announcedRetentionDays, transport_meeting_id: knownMeetingId } = await database
      .selectFrom('meeting_occurrence')
      .select(['series_id', 'announced_retention_days', 'transport_meeting_id'])
      .where('id', '=', occurrenceId)
      .executeTakeFirstOrThrow();
    const organization = await database.selectFrom('organization').selectAll().executeTakeFirstOrThrow();
    const retentionDays = announcedRetentionDays ?? organization.retention_days;
    const ownName = normalizeDisplayName(agentDisplayName(organization.agent_name));
    const isSelf = (displayName: string) => normalizeDisplayName(displayName) === ownName;
    let meetingId = knownMeetingId ?? undefined;
    const findMeetingId = async () => (meetingId ??= (await occurrences.find(occurrenceId))?.transport_meeting_id ?? undefined);
    return {
      identity: {
        agentName: organization.agent_name,
        organizationName: organization.name,
        // After a restart, people who join must hear what the others were told.
        retentionDays,
        processorName: [...new Set([this.transport.processorName, this.voiceProvider.processorName])].join(' and '),
      },
      gate: new ResponseGate([organization.agent_name, ...organization.agent_aliases]),
      voiceProvider: this.voiceProvider,
      tools: this.memoryTools.forMeeting(occurrenceId, seriesId),
      logger: this.logger.child({ occurrenceId }),
      followUpWindowMilliseconds: environment.FOLLOW_UP_WINDOW_SECONDS * 1000,
      voiceSessionMilliseconds: environment.VOICE_SESSION_MINUTES * 60_000,
      reconnectDelayMilliseconds: 1_000,
      access: async () => {
        const [version, audience] = await Promise.all([
          currentAccessVersion(database),
          this.audience.evaluate(occurrenceId),
        ]);
        return { version, audience };
      },
      presentParticipants: async () => {
        const participants = await database
          .selectFrom('occurrence_participant')
          .select(['transport_participant_id', 'display_name'])
          .where('occurrence_id', '=', occurrenceId)
          .where('present', '=', true)
          .execute();
        return participants
          .filter((participant) => !isSelf(participant.display_name))
          .map((participant) => participant.transport_participant_id);
      },
      isSelf,
      spendResponse: async () => {
        const update = await database
          .updateTable('meeting_occurrence')
          .set((expression) => ({ response_count: expression('response_count', '+', 1) }))
          .where('id', '=', occurrenceId)
          .where('response_count', '<', environment.MAX_RESPONSES_PER_MEETING)
          .executeTakeFirst();
        return update.numUpdatedRows === 1n;
      },
      recordTurn: (speaker, turn) => transcript.record(occurrenceId, { speaker, text: turn.text, spokenAt: turn.startedAt }),
      recentTurns: (limit) => transcript.recent(occurrenceId, limit),
      forgetTranscript: () => transcript.forget(occurrenceId),
      isIntroduced: async () => (await occurrences.find(occurrenceId))?.introduced_at != null,
      markIntroduced: async () => {
        await database
          .updateTable('meeting_occurrence')
          .set({ introduced_at: new Date(), announced_retention_days: retentionDays })
          .where('id', '=', occurrenceId)
          .execute();
      },
      postChat: async (message) => {
        const transportMeetingId = await findMeetingId();
        if (transportMeetingId !== undefined) await this.transport.postChat(transportMeetingId, message);
      },
      setHealth: async (healthy, reason) => {
        await occurrences.apply(occurrenceId, healthy ? 'recovered' : 'degraded', reason);
      },
      requestLeave: async () => {
        try {
          await occurrences.requestStop(occurrenceId);
        } catch (error) {
          // People were told that it leaves, and that must not wait for the database.
          const transportMeetingId = await findMeetingId();
          if (transportMeetingId !== undefined) await this.transport.leave(transportMeetingId);
          throw error;
        }
      },
    };
  }
}
