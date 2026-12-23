import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from 'pino';
import type { AudienceDecision } from '../authorization/audience.js';
import { type AgentPresence, BYTES_PER_MILLISECOND, type MediaChannel } from '../transport/media-channel.js';
import type { ResponseOutcome, SpokenTurn, VoiceProvider, VoiceSession } from '../voice/voice-provider.js';
import type { ResponseGate, TurnIntent } from './response-gate.js';
import { SpeakerTimeline } from './speaker-timeline.js';
import type { ToolSet } from './tool-set.js';
import * as wording from './wording.js';

const REMEMBERED_LINES = 40;
const LINES_FOR_JUDGEMENT = 4;
const MAX_TOOL_ROUNDS = 4;
const MAX_TOOL_CALLS_PER_ROUND = 4;
const LATE_JOINER_DELAY_MILLISECONDS = 3_000;
const INTRODUCTION_TIMEOUT_MILLISECONDS = 60_000;
const MAINTENANCE_INTERVAL_MILLISECONDS = 15_000;
const LONGEST_RECONNECT_DELAY_MILLISECONDS = 15_000;
const FAILURES_BEFORE_DEGRADED = 3;
/** A voice session that ends sooner than this counts as a failure, even though it opened. */
const STABLE_SESSION_MILLISECONDS = 60_000;
/** Silence from the voice provider, beyond the speech still being played, after which an answer is given up. */
const ANSWER_TIMEOUT_MILLISECONDS = 30_000;
const NOTICE_ATTEMPTS = 4;
/** Leaving does not wait longer than this for its own acknowledgement. */
const FAREWELL_LIMIT_MILLISECONDS = 3_000;

interface Access {
  version: string;
  audience: AudienceDecision;
}

/** What a conversation needs from the rest of the application, already bound to one meeting. */
export interface ConversationHost {
  readonly identity: wording.AgentIdentity;
  readonly gate: ResponseGate;
  readonly voiceProvider: VoiceProvider;
  readonly tools: ToolSet;
  readonly logger: Logger;
  readonly followUpWindowMilliseconds: number;
  readonly voiceSessionMilliseconds: number;
  readonly reconnectDelayMilliseconds: number;
  access(): Promise<Access>;
  /** Identifiers of everyone in the room except the agent itself. */
  presentParticipants(): Promise<string[]>;
  isSelf(displayName: string): boolean;
  /** Counts an answer against the meeting's limit; false when none are left. */
  spendResponse(): Promise<boolean>;
  recordTurn(speaker: string | null, turn: SpokenTurn): Promise<void>;
  recentTurns(limit: number): Promise<{ speaker: string | null; text: string }[]>;
  /** Records the objection first, so it holds even when deleting fails. Safe to repeat, also after the meeting. */
  forgetTranscript(): Promise<void>;
  isIntroduced(): Promise<boolean>;
  markIntroduced(): Promise<void>;
  postChat(message: string): Promise<void>;
  setHealth(healthy: boolean, reason: string): Promise<void>;
  /** Takes the agent out directly when the request itself cannot be stored. */
  requestLeave(): Promise<void>;
}

/**
 * One live meeting. Owns when the agent speaks, when it stops, and what it is allowed to know.
 *
 * `generation` changes whenever pending output must be thrown away. Anything asynchronous
 * captures it first and gives up if it has moved on.
 */
export class Conversation {
  private readonly speakers = new SpeakerTimeline();
  private readonly timers = new Set<NodeJS.Timeout>();
  private media: MediaChannel | undefined;
  private voice: VoiceSession | undefined;
  private voiceOpenedAt = 0;
  private access: Access | undefined;
  /** Everything that replaces the voice session runs here in turn, so an older access can never win. */
  private accessWork: Promise<unknown> = Promise.resolve();
  private silencing: Promise<void> = Promise.resolve();
  private turnWork: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private toolRounds = 0;
  private responding = false;
  private speaking = false;
  private introducing = false;
  private introduced = false;
  private closed = false;
  private objected = false;
  private healthy = true;
  private healthReason = 'starting';
  /** What the rest of the application was last told; unknown until the first report succeeds. */
  private reportedHealth: boolean | undefined;
  private starting: Promise<void> | undefined;
  private shortSessions = 0;
  private answerTimer: NodeJS.Timeout | undefined;
  private playbackMilliseconds = 0;
  private isDisclosurePosted = false;
  private introductionFailures = 0;
  private presentAtIntroduction: string[] = [];
  private limitAnnounced = false;
  private pauseAnnounced = false;
  private followUpUntil = 0;
  private currentTurn: string | undefined;
  private spokenText = '';
  private references = new Set<string>();
  private lines: { by: 'room' | 'agent'; text: string }[] = [];
  private readonly informed = new Set<string>();
  private lateJoinerTimer: NodeJS.Timeout | undefined;

  constructor(private readonly host: ConversationHost) {}

  /** Called on first connection and again whenever the room's audio path is re-established. */
  async attachMedia(media: MediaChannel): Promise<void> {
    if (this.closed) return media.close();
    const previous = this.media;
    // Whatever was playing on the old connection was not heard to the end.
    if (previous !== undefined) this.onMediaLost();
    previous?.close();
    this.media = media;
    media.listen({
      audio: (samples) => {
        if (this.introduced && !this.closed && this.media === media) this.voice?.hear(samples);
      },
      playbackFinished: () => this.media === media && this.onPlaybackFinished(),
      closed: () => this.media === media && this.onMediaLost(),
    });
    try {
      this.starting ??= this.start();
      await this.starting;
    } catch (error) {
      this.starting = undefined;
      if (this.media === media) this.media = undefined;
      throw error;
    }
    if (this.isClosed() || this.media !== media) return;
    await this.reportHealth(this.hasStableVoice, 'audio_connected');
    this.showResting();
    if (this.introduced) await this.informNewcomers();
    else this.introduce();
  }

  private async start(): Promise<void> {
    const turns = await this.host.recentTurns(REMEMBERED_LINES);
    this.lines = turns.map((turn) => ({ by: 'room', text: roomLine(turn.speaker, turn.text) }));
    this.introduced = await this.host.isIntroduced();
    if (!this.introduced) this.requireIntroduction();
    this.every(MAINTENANCE_INTERVAL_MILLISECONDS, () => this.maintain());
    await this.afterAccessWork(() => this.reconnectVoice('starting'));
  }

  get hasMedia(): boolean {
    return this.media !== undefined;
  }

  onSpeech(participantId: string, displayName: string, speaking: boolean, at: Date): void {
    this.speakers.record(participantId, displayName, speaking, at);
  }

  onChat(displayName: string, text: string): void {
    // Our own notices contain the words of an objection, so they must never be read as one.
    if (this.host.isSelf(displayName)) return;
    const intent = this.host.gate.evaluate(text, false);
    if (this.closed) {
      // Leaving takes a moment, and the transcript outlives the conversation.
      if (intent === 'object') void this.forgetAfterwards();
      if (intent === 'ask_if_objection' && !this.objected) void this.chat(wording.objectionUnclear(this.host.identity));
      return;
    }
    // Chat is a way to object or dismiss without speaking up. Questions are answered aloud, so they are asked aloud.
    if (intent === 'object' || intent === 'dismiss') this.stopNow(intent);
    if (intent === 'ask_if_objection') {
      // Not queued: a turn ahead of it may be waiting for a voice session that is down.
      void this.stopIfObjection(text);
    }
  }

  async onParticipantsChanged(): Promise<void> {
    // Nothing from memory is spoken before the introduction ends, and that is when access is next checked.
    if (this.closed || !this.introduced) return;
    await this.refreshAccess();
    if (this.isClosed()) return;
    await this.informNewcomers();
  }

  /** Tells everyone who missed the introduction what it said. Nobody counts as told until the notice was posted. */
  private async informNewcomers(failures = 0): Promise<void> {
    if ((await this.uninformed()).length === 0 || this.isClosed()) return;
    // People tend to join together; one notice covers the group.
    this.lateJoinerTimer ??= this.after(LATE_JOINER_DELAY_MILLISECONDS * 2 ** failures, () => {
      this.lateJoinerTimer = undefined;
      void this.postNotice(failures).catch((error: unknown) => {
        this.host.logger.error({ error }, 'People who joined late could not be informed');
      });
    });
  }

  private async postNotice(failures: number): Promise<void> {
    const newcomers = await this.uninformed();
    if (newcomers.length === 0 || this.isClosed()) return;
    if (await this.chat(wording.lateJoinerNotice(this.host.identity))) {
      for (const participant of newcomers) this.informed.add(participant);
    } else if (failures + 1 < NOTICE_ATTEMPTS) await this.informNewcomers(failures + 1);
    else this.host.logger.error('People who joined late have not been told that speech is processed; chat is not working');
  }

  private async uninformed(): Promise<string[]> {
    return (await this.host.presentParticipants()).filter((participant) => !this.informed.has(participant));
  }

  close(presence: AgentPresence = 'leaving'): void {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    for (const timer of this.timers) clearTimeout(timer);
    this.voice?.close();
    this.voice = undefined;
    this.media?.showPresence(presence);
    this.media?.close();
    this.media = undefined;
    this.lines = [];
  }

  // --- introduction -------------------------------------------------------------------------

  /** Counts from the moment the room is connected, whether or not the voice provider can be reached. */
  private requireIntroduction(): void {
    void this.postDisclosure(wording.introduction(this.host.identity));
    this.after(INTRODUCTION_TIMEOUT_MILLISECONDS, () => {
      if (this.introduced) return;
      // Without a disclosure nothing may be processed, so staying would serve nobody.
      this.host.logger.error('The introduction could not be delivered; leaving');
      void this.leave();
    });
  }

  private introduce(): void {
    if (this.introduced || this.introducing || this.voice === undefined || this.media === undefined) return;
    const text = wording.introduction(this.host.identity);
    this.introducing = true;
    this.responding = true;
    this.voice.speakExactly(text);
    if (!this.isDisclosurePosted) void this.postDisclosure(text);
  }

  private async postDisclosure(text: string): Promise<void> {
    this.isDisclosurePosted = true;
    // Whoever arrives after this moment missed part of it and is informed separately.
    this.presentAtIntroduction = await this.host.presentParticipants().catch(() => []);
    this.isDisclosurePosted = await this.chat(text);
  }

  private async finishIntroduction(): Promise<void> {
    await this.host.markIntroduced();
    for (const participant of this.presentAtIntroduction) this.informed.add(participant);
    this.introducing = false;
    this.introduced = true;
    this.showResting();
    await this.refreshAccess();
    await this.announceAudience();
    await this.informNewcomers();
  }

  // --- turns --------------------------------------------------------------------------------

  private onTurnStarted(): void {
    // A cough while an answer is being prepared must not cancel it; talking over the agent does.
    if (this.speaking) void this.interrupt();
  }

  private onTurnFinished(turn: SpokenTurn): void {
    if (this.closed || turn.text.trim() === '') return;
    const isPossibleFollowUp = this.responding || turn.startedAt.getTime() < this.followUpUntil;
    const intent = this.host.gate.evaluate(turn.text, isPossibleFollowUp);
    if (intent === 'object' || intent === 'dismiss') return this.stopNow(intent);
    // Asked at once: in the queue it could wait until the meeting is over.
    const objection = intent === 'ask_if_objection' ? this.stopIfObjection(turn.text) : undefined;
    this.queueTurn(async () => {
      const speaker = this.speakers.speakerDuring(turn.startedAt, turn.endedAt) ?? null;
      this.remember('room', roomLine(speaker, turn.text));
      await this.host.recordTurn(speaker, turn).catch((error: unknown) => {
        this.host.logger.error({ error }, 'A turn could not be stored');
      });
      if (await objection) return;
      await this.act(intent, turn.text);
    });
  }

  /** Never waits behind other turns: one of them may be waiting for a voice session that is down. */
  private stopNow(intent: 'object' | 'dismiss'): void {
    const stop = intent === 'object' ? this.stopForObjection() : this.leave(wording.dismissalAcknowledged);
    void stop.catch((error: unknown) => this.host.logger.error({ error }, 'The meeting could not be left'));
  }

  private queueTurn(work: () => Promise<void>): void {
    this.turnWork = this.turnWork
      .then(() => (this.closed ? undefined : work()))
      .catch((error: unknown) => this.host.logger.error({ error }, 'A turn could not be handled'));
  }

  private async act(intent: Exclude<TurnIntent, 'object' | 'dismiss'>, text: string): Promise<void> {
    switch (intent) {
      case 'ignore':
        return;
      case 'respond':
        return this.answer(text);
      // Once it is known not to be an objection, it may still be a question that mentions recording.
      case 'ask_if_objection':
      case 'ask_if_addressed':
        return this.judgeAddressedThenAnswer(text);
    }
  }

  private async judgeAddressedThenAnswer(text: string): Promise<void> {
    const recent = this.lines.slice(-LINES_FOR_JUDGEMENT - 1, -1).map((line) => line.text);
    if (await this.judge(wording.addressedQuestion(this.host.identity.agentName, recent, text))) await this.answer(text);
  }

  /** Undefined means nobody could tell. For a question that is a no; for an objection the person is asked. */
  private async judge(question: string): Promise<boolean | undefined> {
    try {
      return await this.voice?.judge(question);
    } catch (error) {
      this.host.logger.warn({ error }, 'A judgement failed');
      return undefined;
    }
  }

  private async stopIfObjection(text: string): Promise<boolean> {
    const isObjection = await this.judge(wording.objectionQuestion(text));
    if (this.isClosed()) {
      // It ended before anyone could tell. Someone who refuses and is let go must not find it was kept.
      if (isObjection !== false) await this.forgetAfterwards();
      return true;
    }
    if (isObjection === true) await this.stopForObjection();
    if (isObjection === undefined) await this.chat(wording.objectionUnclear(this.host.identity));
    return isObjection === true;
  }

  /** An objection that arrives when the agent is already on its way out still deletes what it kept. */
  private async forgetAfterwards(): Promise<void> {
    if (this.objected) return;
    this.objected = true;
    await this.persist('The transcript', () => this.host.forgetTranscript());
    await this.chat(wording.lateObjectionAcknowledged);
  }

  private async stopForObjection(): Promise<void> {
    this.objected = true;
    // Processing stops first; deleting and leaving can take a moment.
    this.close();
    let acknowledgement = wording.objectionAcknowledged(this.host.identity);
    try {
      await this.host.forgetTranscript();
    } catch (error) {
      this.host.logger.fatal({ error }, 'A participant objected but the transcript could not be deleted; retrying');
      acknowledgement = wording.objectionPartlyApplied;
      void this.persist('The transcript', () => this.host.forgetTranscript());
    }
    await this.sayFarewell(acknowledgement);
    await this.persist('The request to leave', () => this.host.requestLeave());
  }

  private async leave(notice?: string): Promise<void> {
    this.close();
    if (notice !== undefined) await this.sayFarewell(notice);
    await this.persist('The request to leave', () => this.host.requestLeave());
  }

  private async sayFarewell(notice: string): Promise<void> {
    await Promise.race([this.chat(notice), delay(FAREWELL_LIMIT_MILLISECONDS, undefined, { ref: false })]);
  }

  /** What was promised to the room outlives a short database outage, so it is repeated until it is done. */
  private async persist(what: string, action: () => Promise<void>): Promise<void> {
    for (let failures = 0; ; failures += 1) {
      try {
        return await action();
      } catch (error) {
        this.host.logger.error({ error, failures: failures + 1 }, `${what} could not be completed; retrying`);
        await delay(this.backoff(failures), undefined, { ref: false });
      }
    }
  }

  // --- answering ----------------------------------------------------------------------------

  private async answer(text: string): Promise<void> {
    const isWithinLimit = await this.host.spendResponse();
    if (this.isClosed()) return;
    if (!isWithinLimit) {
      if (!this.limitAnnounced) await this.chat(wording.responseLimitReached);
      this.limitAnnounced = true;
      return;
    }
    if (this.responding || this.speaking) await this.interrupt();
    this.generation += 1;
    this.toolRounds = 0;
    this.references.clear();
    this.currentTurn = text;
    const generation = this.generation;
    await this.silencing;
    await this.refreshAccess();
    if (generation === this.generation) this.requestResponse();
  }

  private requestResponse(): void {
    if (this.voice === undefined) {
      void this.chat(wording.answerFailed);
      return;
    }
    this.responding = true;
    this.media?.showPresence('thinking');
    this.voice.respond();
    this.expectProgress();
  }

  /** Without a limit, a provider that stops replying would leave the agent mute until its session expires. */
  private expectProgress(): void {
    if (this.introducing) return;
    this.stopWaiting();
    this.answerTimer = this.after(ANSWER_TIMEOUT_MILLISECONDS + this.playbackMilliseconds, () => {
      this.answerTimer = undefined;
      const stalled = this.voice;
      this.onVoiceLost('answer_timeout');
      stalled?.close();
    });
  }

  private stopWaiting(): void {
    if (this.answerTimer === undefined) return;
    clearTimeout(this.answerTimer);
    this.timers.delete(this.answerTimer);
    this.answerTimer = undefined;
  }

  private failAnswer(): void {
    void this.chat(wording.answerFailed);
    this.abandonResponse();
  }

  /** Speech already queued in the room must stop too, or nobody could interrupt it. */
  private abandonResponse(): void {
    if (this.speaking) void this.interrupt();
    else this.endResponse();
  }

  private onSpeechGenerated(samples: Buffer): void {
    if (!this.responding || this.media === undefined) return;
    if (!this.speaking) {
      this.speaking = true;
      this.media.startUtterance();
      this.media.showPresence('speaking');
    }
    this.media.play(samples);
    this.playbackMilliseconds += samples.length / BYTES_PER_MILLISECOND;
    this.expectProgress();
  }

  private onResponseFinished(outcome: ResponseOutcome): void {
    if (!this.responding || outcome.status === 'cancelled') return;
    if (outcome.status === 'failed' || (this.introducing && !this.speaking)) {
      if (this.introducing) {
        this.introducing = false;
        this.after(this.backoff(this.introductionFailures), () => this.introduce());
        this.introductionFailures += 1;
        this.abandonResponse();
      } else this.failAnswer();
      return;
    }
    this.spokenText = `${this.spokenText} ${outcome.text}`.trim();
    if (outcome.toolCalls.length > 0) {
      void this.runTools(outcome).catch((error: unknown) => {
        this.host.logger.error({ error }, 'Tool results could not be used');
        this.failAnswer();
      });
    } else if (this.speaking) {
      this.media?.endUtterance();
    } else {
      this.endResponse();
    }
  }

  private async runTools(outcome: ResponseOutcome): Promise<void> {
    const { generation, voice, access } = this;
    this.toolRounds += 1;
    const isOverLimit = this.toolRounds > MAX_TOOL_ROUNDS || outcome.toolCalls.length > MAX_TOOL_CALLS_PER_ROUND;
    const results = await Promise.all(
      outcome.toolCalls.map(async (call) => {
        if (isOverLimit) return { callId: call.callId, output: '{"error":"too_many_tool_calls"}', references: [] };
        const { output, references } = await this.host.tools.run(call.name, call.argumentsJson);
        return { callId: call.callId, output, references };
      }),
    );
    if (generation !== this.generation || voice !== this.voice || voice === undefined) return;
    // Someone may have walked in while the lookup ran. The model must not see results it may not say.
    await this.refreshAccess();
    // A changed access already restarted this answer on a new session.
    if (generation !== this.generation || access !== this.access) return;
    voice.addToolResults(results.map(({ callId, output }) => ({ callId, output })));
    for (const reference of results.flatMap((result) => result.references)) this.references.add(reference);
    if (isOverLimit) {
      this.failAnswer();
      return;
    }
    voice.respond();
    this.expectProgress();
  }

  private onPlaybackFinished(): void {
    if (!this.speaking) return;
    this.voice?.markHeard();
    if (this.introducing) {
      void this.finishIntroduction().catch((error: unknown) => {
        this.host.logger.error({ error }, 'The introduction could not be recorded; leaving');
        void this.leave();
      });
    } else {
      this.remember('agent', `${this.host.identity.agentName}: ${this.spokenText}`);
      if (this.references.size > 0) void this.chat(`Sources: ${[...this.references].join(' · ')}`);
    }
    this.endResponse();
  }

  private endResponse(): void {
    this.responding = false;
    this.speaking = false;
    this.spokenText = '';
    this.playbackMilliseconds = 0;
    this.stopWaiting();
    this.references.clear();
    this.currentTurn = undefined;
    this.followUpUntil = Date.now() + this.host.followUpWindowMilliseconds;
    this.showResting();
  }

  /** Stops generating, silences the room, and removes what nobody heard from the model's history. */
  private interrupt(): Promise<void> {
    this.silencing = this.stopSpeaking().catch((error: unknown) => {
      this.host.logger.error({ error }, 'The room could not be silenced cleanly');
    });
    return this.silencing;
  }

  private async stopSpeaking(): Promise<void> {
    const { voice, media, speaking } = this;
    this.generation += 1;
    this.endResponse();
    voice?.cancelResponse();
    if (!speaking || media === undefined) return;
    this.remember('agent', `${this.host.identity.agentName} began to answer and was interrupted.`);
    const heardMilliseconds = await media.stopPlayback();
    voice?.truncateUnheard(heardMilliseconds);
  }

  // --- access -------------------------------------------------------------------------------

  /**
   * Compares what this conversation may know with what it was opened with. Any change means the
   * voice model's history may hold something it should not, so the session is replaced.
   */
  private refreshAccess(): Promise<void> {
    return this.afterAccessWork(async () => {
      if (this.closed || this.access === undefined) return;
      const previous = this.access;
      const access = await this.readAccess();
      if (isSameAccess(previous, access)) return;
      const turn = this.currentTurn;
      const wasAnswering = this.responding && turn !== undefined;
      if (this.responding) await this.interrupt();
      const generation = this.generation;
      // The agent's own earlier answers may repeat evidence that is no longer allowed.
      this.lines = this.lines.filter((line) => line.by === 'room');
      this.voice?.close();
      this.voice = undefined;
      this.access = access;
      await this.reconnectVoice('access_changed', turn);
      if (this.isClosed()) return;
      if (wasAnswering && access.audience.cleared && generation === this.generation) {
        // The question still stands; only the evidence it may use has changed.
        this.currentTurn = turn;
        this.requestResponse();
      }
      this.showResting();
      await this.announceAudience();
    });
  }

  private afterAccessWork(work: () => Promise<void>): Promise<void> {
    const result = this.accessWork.then(work);
    this.accessWork = result.catch(() => undefined);
    return result;
  }

  /** Memory stays off when the audience cannot be determined at all. */
  private async readAccess(): Promise<Access> {
    try {
      return await this.host.access();
    } catch (error) {
      this.host.logger.error({ error }, 'Audience authorization could not be determined; memory is paused');
      return { version: 'unknown', audience: { cleared: false, reason: 'participants_unknown' } };
    }
  }

  private async announceAudience(): Promise<void> {
    const audience = this.access?.audience;
    if (audience === undefined || !this.introduced || audience.cleared !== this.pauseAnnounced) return;
    this.pauseAnnounced = !audience.cleared;
    if (audience.cleared) await this.chat(wording.memoryResumed);
    else await this.chat(wording.memoryPaused(audience.reason === 'unlisted_participant' ? audience.names : []));
  }

  // --- voice session ------------------------------------------------------------------------

  private async openVoice(latestRequest?: string, onlyWhileIdle = false): Promise<void> {
    const access = this.access ?? (await this.readAccess());
    const cleared = access.audience.cleared;
    // An unauthorized audience gets a session that has never seen anything but the request itself.
    const background = cleared ? this.lines.map((line) => line.text) : [];
    if (!cleared && latestRequest !== undefined) background.push(latestRequest);
    // Assigned before connecting because the provider may call back while the connection is still opening.
    let opened: VoiceSession | undefined = undefined;
    const isCurrent = () => opened !== undefined && this.voice === opened && !this.closed;
    opened = await this.host.voiceProvider.connect(
      {
        instructions: wording.sessionInstructions(this.host.identity, cleared, new Date()),
        tools: cleared ? this.host.tools.definitions : [],
        // Not the aliases: those are misspellings, and suggesting them would make them more likely.
        vocabulary: [this.host.identity.agentName],
        context: background.join('\n'),
      },
      {
        turnStarted: () => isCurrent() && this.onTurnStarted(),
        turnFinished: (turn) => isCurrent() && this.onTurnFinished(turn),
        speech: (samples) => isCurrent() && this.onSpeechGenerated(samples),
        responseFinished: (outcome) => isCurrent() && this.onResponseFinished(outcome),
        closed: (reason) => isCurrent() && this.onVoiceLost(reason),
      },
    );
    if (this.closed || (onlyWhileIdle && (this.responding || this.speaking))) return opened.close();
    const previous = this.voice;
    this.voice = opened;
    this.voiceOpenedAt = Date.now();
    this.access = access;
    previous?.close();
  }

  private onVoiceLost(reason: string): void {
    this.host.logger.warn({ reason }, 'The voice session closed unexpectedly');
    this.voice = undefined;
    this.shortSessions = Date.now() - this.voiceOpenedAt < STABLE_SESSION_MILLISECONDS ? this.shortSessions + 1 : 0;
    const wasIntroducing = this.introducing;
    if (this.responding) {
      this.generation += 1;
      void this.media?.stopPlayback();
      if (!wasIntroducing) void this.chat(wording.answerFailed);
      this.endResponse();
    }
    this.introducing = false;
    void this.afterAccessWork(async () => {
      await this.reconnectVoice(reason);
      if (!this.isClosed()) this.introduce();
    });
  }

  /** Keeps trying while the meeting lasts; the meeting itself is left once it has been degraded too long. */
  private async reconnectVoice(reason: string, latestRequest?: string): Promise<void> {
    // One drop is reconnected at once; repeated ones wait longer each time.
    let failures = Math.max(0, this.shortSessions - 1);
    while (!this.isClosed() && this.voice === undefined) {
      if (failures >= FAILURES_BEFORE_DEGRADED || this.shortSessions >= FAILURES_BEFORE_DEGRADED) {
        await this.reportHealth(false, 'voice_unavailable');
      }
      if (failures > 0) await new Promise<void>((resolve) => void this.after(this.backoff(failures - 1), resolve));
      if (this.isClosed()) return;
      try {
        await this.openVoice(latestRequest);
        await this.reportHealth(this.media !== undefined && this.hasStableVoice, 'voice_connected');
      } catch (error) {
        failures += 1;
        this.host.logger.warn({ error, reason, failures }, 'The voice session could not be opened');
      }
    }
  }

  private get hasStableVoice(): boolean {
    return this.voice !== undefined && this.shortSessions < FAILURES_BEFORE_DEGRADED;
  }

  private backoff(failures: number): number {
    return Math.min(this.host.reconnectDelayMilliseconds * 2 ** failures, LONGEST_RECONNECT_DELAY_MILLISECONDS);
  }

  private maintain(): void {
    if (this.voice !== undefined && Date.now() - this.voiceOpenedAt >= STABLE_SESSION_MILLISECONDS && this.shortSessions > 0) {
      this.shortSessions = 0;
      void this.reportHealth(this.media !== undefined, 'voice_connected');
    }
    // Repeats a report that could not be written.
    void this.reportHealth(this.healthy, this.healthReason);
    this.replaceAgingVoiceSession();
  }

  private replaceAgingVoiceSession(): void {
    const isIdle = !this.responding && !this.speaking && this.voice !== undefined;
    if (!isIdle || Date.now() - this.voiceOpenedAt < this.host.voiceSessionMilliseconds) return;
    // The old session keeps listening until its replacement is ready.
    void this.afterAccessWork(async () => {
      if (!this.isClosed() && this.voice !== undefined) await this.openVoice(undefined, true);
    }).catch((error: unknown) => {
      this.host.logger.warn({ error }, 'The voice session could not be replaced yet');
    });
  }

  // --- media and presence -------------------------------------------------------------------

  private onMediaLost(): void {
    this.media = undefined;
    this.generation += 1;
    if (this.responding) this.voice?.cancelResponse();
    // How much was heard is unknown now, and must not distort the next truncation.
    this.voice?.markHeard();
    this.introducing = false;
    this.endResponse();
    void this.reportHealth(false, 'audio_lost');
  }

  private async reportHealth(healthy: boolean, reason: string): Promise<void> {
    if (this.closed) return;
    this.healthReason = reason;
    if (healthy !== this.healthy) {
      this.healthy = healthy;
      this.showResting();
    }
    if (healthy === this.reportedHealth) return;
    try {
      await this.host.setHealth(healthy, reason);
      this.reportedHealth = healthy;
    } catch (error) {
      this.host.logger.error({ error }, 'Meeting health could not be recorded');
    }
  }

  private showResting(): void {
    // Before the introduction ends nothing is heard, so the tile must not invite anyone to speak.
    if (this.responding || (this.healthy && !this.introduced)) return;
    const paused = this.access !== undefined && !this.access.audience.cleared;
    this.media?.showPresence(!this.healthy ? 'degraded' : paused ? 'paused' : 'listening');
  }

  private remember(by: 'room' | 'agent', text: string): void {
    this.lines.push({ by, text });
    this.lines = this.lines.slice(-REMEMBERED_LINES);
  }

  private async chat(message: string): Promise<boolean> {
    try {
      await this.host.postChat(message);
      return true;
    } catch (error) {
      this.host.logger.warn({ error }, 'A chat message could not be posted');
      return false;
    }
  }

  /** `closed` can change during any await, which control-flow narrowing cannot see. */
  private isClosed(): boolean {
    return this.closed;
  }

  private after(milliseconds: number, action: () => void): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      action();
    }, milliseconds);
    this.timers.add(timer);
    return timer;
  }

  private every(milliseconds: number, action: () => void): void {
    this.after(milliseconds, () => {
      action();
      if (!this.closed) this.every(milliseconds, action);
    });
  }
}

function roomLine(speaker: string | null, text: string): string {
  return `${speaker ?? 'Someone'}: ${text}`;
}

function isSameAccess(first: Access, second: Access): boolean {
  return first.version === second.version && first.audience.cleared === second.audience.cleared;
}
