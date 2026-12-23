import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Logger } from 'pino';
import { agentDisplayName } from '../authorization/audience.js';
import { ENVIRONMENT } from '../configuration/configuration.module.js';
import type { Environment } from '../configuration/environment.js';
import { Database } from '../database/database.js';
import { LOGGER } from '../observability/logger.js';
import { type JoinRequest, type LiveTransportMeeting, MeetingTransport, TransportError } from '../transport/meeting-transport.js';
import { EVENT_FOR_STATUS } from './lifecycle.js';
import { hashMediaToken } from './media-token.js';
import { type Occurrence, Occurrences } from './occurrences.js';

const TICK_MILLISECONDS = 1_000;
const LEAVE_CONFIRMATION_SECONDS = 30;
const PROVIDER_RETRY_MILLISECONDS = 10_000;
const SHUTDOWN_RETRY_MILLISECONDS = 1_000;
/** Longer than a join request may take, and shorter than the container's grace period. */
const SHUTDOWN_LIMIT_MILLISECONDS = 17_000;
const RECONCILE_EVERY_SECONDS = 60;
const RECEIVED_MESSAGE_LIFETIME_HOURS = 48;

/**
 * Moves meetings through their lifecycle. The database holds every intention, so a restart
 * continues where it stopped, and the operator CLI needs no network path to this process.
 */
@Injectable()
export class MeetingOrchestrator implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly busy = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private lastReconciledAt = 0;
  private stopping = false;
  private reconciling: Promise<void> | undefined;

  constructor(
    @Inject(ENVIRONMENT) private readonly environment: Environment,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly database: Database,
    private readonly occurrences: Occurrences,
    private readonly transport: MeetingTransport,
  ) {}

  onApplicationBootstrap(): void {
    this.schedule();
  }

  /** A stopped server cannot hear a request to leave, so it takes its agents out first. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    const inRoom = (await this.occurrences.live(this.transport.name)).filter((occurrence) => occurrence.transport_meeting_id !== null);
    await Promise.race([
      // A join still under way leaves by itself once it knows its agent.
      Promise.all([...inRoom.map((occurrence) => this.leaveBeforeStopping(occurrence.id)), this.idle()]),
      delay(SHUTDOWN_LIMIT_MILLISECONDS, undefined, { ref: false }),
    ]);
  }

  private async leaveBeforeStopping(occurrenceId: string): Promise<void> {
    for (;;) {
      const occurrence = await this.occurrences.find(occurrenceId);
      if (occurrence === undefined || occurrence.ended_at !== null) return;
      await this.leave(occurrence, 'server_stopped');
    }
  }

  private schedule(): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      void this.tick()
        .catch((error: unknown) => this.logger.error({ error }, 'Meeting orchestration failed; retrying'))
        .finally(() => this.schedule());
    }, TICK_MILLISECONDS);
  }

  async tick(now = new Date()): Promise<void> {
    const live = await this.occurrences.live(this.transport.name);
    if (now.getTime() - this.lastReconciledAt >= RECONCILE_EVERY_SECONDS * 1000) {
      this.lastReconciledAt = now.getTime();
      // In the background: a slow provider must not delay a request to leave.
      this.reconciling ??= this.reconcile(live, now)
        .catch((error: unknown) => this.logger.error({ error }, 'Meetings could not be reconciled'))
        .finally(() => (this.reconciling = undefined));
    }
    let occupied = live.filter((occurrence) => occurrence.state !== 'requested').length;
    for (const occurrence of live) {
      if (this.busy.has(occurrence.id)) continue;
      if (occurrence.stop_requested_at !== null && occurrence.state !== 'leaving') {
        this.inBackground(occurrence, () => this.leave(occurrence, 'requested'));
      } else if (occurrence.state === 'requested') {
        // The people who wanted it there have long started without it, or gone home.
        if (now.getTime() - occurrence.requested_at.getTime() >= this.environment.ADMISSION_TIMEOUT_SECONDS * 1000) {
          await this.occurrences.apply(occurrence.id, 'failed', 'not_started_in_time');
          continue;
        }
        if (occupied >= this.environment.MAX_CONCURRENT_MEETINGS) continue;
        occupied += 1;
        this.inBackground(occurrence, () => this.join(occurrence));
      } else {
        const reason = this.expiryReason(occurrence, now);
        if (reason !== undefined) this.inBackground(occurrence, () => this.leave(occurrence, reason));
        else if (occurrence.state === 'joining' && occurrence.transport_meeting_id === null) {
          this.inBackground(occurrence, () => this.recoverJoin(occurrence));
        }
      }
    }
  }

  /** Resolves once work started by earlier ticks has finished. */
  async idle(): Promise<void> {
    while (this.busy.size > 0 || this.reconciling !== undefined) await delay(5);
  }

  private expiryReason(occurrence: Occurrence, now: Date): string | undefined {
    const secondsInState = (now.getTime() - occurrence.state_changed_at.getTime()) / 1000;
    const minutesInMeeting = occurrence.active_at === null ? 0 : (now.getTime() - occurrence.active_at.getTime()) / 60_000;
    if (minutesInMeeting >= this.environment.MAX_MEETING_MINUTES) return 'time_limit';
    switch (occurrence.state) {
      case 'joining':
      case 'awaiting_admission':
        return secondsInState >= this.environment.ADMISSION_TIMEOUT_SECONDS ? 'not_admitted' : undefined;
      case 'degraded':
        return secondsInState >= this.environment.DEGRADED_TIMEOUT_SECONDS ? (occurrence.state_reason ?? 'degraded') : undefined;
      case 'leaving':
        return secondsInState >= LEAVE_CONFIRMATION_SECONDS ? (occurrence.state_reason ?? 'requested') : undefined;
      default:
        return undefined;
    }
  }

  private inBackground(occurrence: Occurrence, work: () => Promise<void>): void {
    this.busy.add(occurrence.id);
    void work()
      .catch((error: unknown) => this.logger.error({ error, occurrenceId: occurrence.id }, 'Meeting work failed'))
      .finally(() => this.busy.delete(occurrence.id));
  }

  // --- joining ------------------------------------------------------------------------------

  private async join(occurrence: Occurrence): Promise<void> {
    if (!(await this.occurrences.apply(occurrence.id, 'join_started'))) return;
    const organization = await this.database.selectFrom('organization').selectAll().executeTakeFirstOrThrow();
    const mediaToken = randomBytes(32).toString('base64url');
    const joinKey = randomUUID();
    await this.database
      .updateTable('meeting_occurrence')
      .set({ media_token_hash: hashMediaToken(mediaToken), join_key: joinKey })
      .where('id', '=', occurrence.id)
      .execute();
    await this.attemptJoin(occurrence.id, organization.installation_id, {
      occurrenceId: occurrence.id,
      installationId: organization.installation_id,
      conferenceUrl: occurrence.conference_url,
      displayName: agentDisplayName(organization.agent_name),
      joinKey,
      mediaToken,
      maximumMinutes: this.environment.MAX_MEETING_MINUTES,
      admissionTimeoutSeconds: this.environment.ADMISSION_TIMEOUT_SECONDS,
    });
  }

  private async attemptJoin(occurrenceId: string, installationId: string, firstRequest: JoinRequest): Promise<void> {
    let request = firstRequest;
    for (;;) {
      const { join_attempts: attempts, stop_requested_at: stopRequestedAt } = await this.database
        .updateTable('meeting_occurrence')
        .set((expression) => ({ join_attempts: expression('join_attempts', '+', 1) }))
        .where('id', '=', occurrenceId)
        .returning(['join_attempts', 'stop_requested_at'])
        .executeTakeFirstOrThrow();
      if (stopRequestedAt !== null || this.stopping) {
        if (attempts > 1) await this.removeStrays(occurrenceId, installationId);
        await this.occurrences.apply(occurrenceId, 'ended', stopRequestedAt === null ? 'server_stopped' : 'requested');
        return;
      }
      try {
        await this.adopt(occurrenceId, await this.transport.join(request));
        if (this.stopping) await this.leaveBeforeStopping(occurrenceId);
        return;
      } catch (error) {
        const failure = error instanceof TransportError ? error : undefined;
        this.logger.warn({ error, occurrenceId, attempts }, 'Joining the meeting failed');
        if (failure?.permanent === true || attempts >= this.environment.MAX_JOIN_ATTEMPTS || this.stopping) {
          // A request that timed out may still have put an agent in the room.
          await this.removeStrays(occurrenceId, installationId);
          await this.occurrences.apply(occurrenceId, 'failed', failure?.message ?? 'join_failed');
          return;
        }
        // An unchanged key makes the provider return the first agent instead of adding a second.
        if (failure?.needsNewKey === true) {
          request = { ...request, joinKey: randomUUID() };
          await this.database.updateTable('meeting_occurrence').set({ join_key: request.joinKey }).where('id', '=', occurrenceId).execute();
        }
        await delay((failure?.retryAfterSeconds ?? 2 ** (attempts - 1)) * 1000, undefined, { ref: false });
      }
    }
  }

  private async adopt(occurrenceId: string, transportMeetingId: string): Promise<void> {
    await this.database
      .updateTable('meeting_occurrence')
      .set({ transport_meeting_id: transportMeetingId })
      .where('id', '=', occurrenceId)
      .execute();
  }

  /** The process stopped between asking for an agent and learning its identifier. */
  private async recoverJoin(occurrence: Occurrence): Promise<void> {
    const { installation_id: installationId } = await this.database
      .selectFrom('organization')
      .select('installation_id')
      .executeTakeFirstOrThrow();
    let live: LiveTransportMeeting[];
    try {
      live = await this.transport.findLive(installationId);
    } catch (error) {
      this.logger.warn({ error, occurrenceId: occurrence.id }, 'An interrupted join could not be checked yet');
      await delay(PROVIDER_RETRY_MILLISECONDS, undefined, { ref: false });
      return;
    }
    const found = live.find((meeting) => meeting.occurrenceId === occurrence.id);
    if (found !== undefined) {
      await this.adopt(occurrence.id, found.transportMeetingId);
      return;
    }
    // The page token existed only in the lost process, so a new join cannot continue the old one.
    await this.occurrences.apply(occurrence.id, 'failed', 'interrupted_while_joining');
  }

  private async removeStrays(occurrenceId: string, installationId: string): Promise<void> {
    try {
      const strays = (await this.transport.findLive(installationId)).filter((meeting) => meeting.occurrenceId === occurrenceId);
      for (const stray of strays) await this.transport.leave(stray.transportMeetingId);
    } catch (error) {
      // Reconciliation removes agents of finished meetings, so the real outcome is still recorded.
      this.logger.warn({ error, occurrenceId }, 'Leftover agents could not be checked');
    }
  }

  // --- leaving and reconciling --------------------------------------------------------------

  private async leave(occurrence: Occurrence, reason: string): Promise<void> {
    if (occurrence.state === 'requested') {
      await this.occurrences.apply(occurrence.id, 'ended', reason);
      return;
    }
    await this.occurrences.apply(occurrence.id, 'leave_started', reason);
    const transportMeetingId = occurrence.transport_meeting_id ?? (await this.occurrences.find(occurrence.id))?.transport_meeting_id;
    if (transportMeetingId != null) {
      try {
        await this.transport.leave(transportMeetingId);
      } catch (error) {
        // The meeting stays "leaving", so later ticks try again; this pause spaces those attempts.
        this.logger.error({ error, occurrenceId: occurrence.id }, 'The agent could not be removed yet');
        await delay(this.stopping ? SHUTDOWN_RETRY_MILLISECONDS : PROVIDER_RETRY_MILLISECONDS, undefined, { ref: false });
        return;
      }
    }
    const wasNeverAdmitted = occurrence.active_at === null && reason === 'not_admitted';
    await this.occurrences.apply(occurrence.id, wasNeverAdmitted ? 'failed' : 'ended', reason);
  }

  /** Asks the provider what is true: a lost event must not leave a meeting, or a bill, running. */
  private async reconcile(live: Occurrence[], now: Date): Promise<void> {
    await this.forgetOldMessages(now);
    await this.occurrences.endAbandoned(this.transport.name, new Date(now.getTime() - this.environment.MAX_MEETING_MINUTES * 60_000));
    for (const occurrence of live) {
      if (occurrence.transport_meeting_id === null || this.busy.has(occurrence.id)) continue;
      try {
        const status = await this.transport.status(occurrence.transport_meeting_id);
        await this.occurrences.apply(occurrence.id, EVENT_FOR_STATUS[status], 'reconciled');
      } catch (error) {
        this.logger.warn({ error, occurrenceId: occurrence.id }, 'Meeting status could not be checked');
      }
    }
    const organization = await this.database.selectFrom('organization').select('installation_id').executeTakeFirst();
    if (organization === undefined) return;
    try {
      const known = new Map(live.map((occurrence) => [occurrence.id, occurrence]));
      for (const meeting of await this.transport.findLive(organization.installation_id)) {
        const occurrence = known.get(meeting.occurrenceId) ?? (await this.occurrences.find(meeting.occurrenceId));
        const isOurs =
          occurrence !== undefined &&
          occurrence.ended_at === null &&
          (occurrence.transport_meeting_id === null || occurrence.transport_meeting_id === meeting.transportMeetingId);
        if (isOurs) continue;
        this.logger.warn({ occurrenceId: meeting.occurrenceId }, 'Removing an agent that belongs to no live meeting');
        await this.transport.leave(meeting.transportMeetingId);
      }
    } catch (error) {
      this.logger.warn({ error }, 'Orphaned agents could not be checked');
    }
  }

  private async forgetOldMessages(now: Date): Promise<void> {
    await this.database
      .deleteFrom('received_message')
      .where('received_at', '<', new Date(now.getTime() - RECEIVED_MESSAGE_LIFETIME_HOURS * 3_600_000))
      .execute();
  }
}
