import { z } from 'zod';
import type { LiveEnvironment } from '../../configuration/environment.js';
import { type JoinRequest, type LiveTransportMeeting, MeetingTransport, TransportError, type TransportStatus } from '../meeting-transport.js';
import { statusFromCode } from './recall-events.js';

const REQUEST_TIMEOUT_MILLISECONDS = 15_000;
const MAX_PAGES = 10;
const MAX_CHAT_LENGTH = 4_000;
const LIVE_STATUSES = [
  'ready',
  'joining_call',
  'in_waiting_room',
  'in_call_not_recording',
  'recording_permission_allowed',
  'recording_permission_denied',
  'in_call_recording',
];
/** Recall.ai has no free machine and adds some every few minutes. */
const NO_CAPACITY = 507;
const EVENTS = [
  'participant_events.join',
  'participant_events.leave',
  'participant_events.update',
  'participant_events.speech_on',
  'participant_events.speech_off',
  'participant_events.chat_message',
];

const createdSchema = z.object({ id: z.string() });
const botSchema = z.object({
  id: z.string(),
  metadata: z.record(z.string(), z.string()).nullish(),
  status_changes: z.array(z.object({ code: z.string() })).default([]),
});
const listSchema = z.object({ next: z.string().nullish(), results: z.array(botSchema) });

/** Recall.ai puts a browser in the meeting, showing our agent page as its camera. */
export class RecallTransport extends MeetingTransport {
  readonly name = 'recall';
  readonly processorName = 'Recall.ai';
  private readonly baseUrl: string;

  constructor(
    private readonly environment: LiveEnvironment,
    baseUrl = `https://${environment.RECALL_REGION}.recall.ai`,
  ) {
    super();
    this.baseUrl = baseUrl;
  }

  async join(request: JoinRequest): Promise<string> {
    const page = new URL('/agent', this.environment.PUBLIC_BASE_URL);
    page.searchParams.set('token', request.mediaToken);
    const bot = await this.call('POST', '/api/v1/bot/', {
      headers: { 'Idempotency-Key': request.joinKey },
      body: {
        meeting_url: request.conferenceUrl,
        bot_name: request.displayName.slice(0, 100),
        metadata: { meetbai_occurrence: request.occurrenceId, meetbai_installation: request.installationId },
        variant: { google_meet: this.environment.RECALL_BOT_VARIANT },
        output_media: { camera: { kind: 'webpage', config: { url: page.href } } },
        recording_config: {
          // Null means zero data retention. Leaving it out would store the meeting indefinitely.
          retention: null,
          video_mixed_mp4: null,
          start_recording_on: 'call_join',
          realtime_endpoints: [
            { type: 'webhook', url: new URL('/webhooks/recall', this.environment.PUBLIC_BASE_URL).href, events: EVENTS },
          ],
        },
        automatic_leave: {
          waiting_room_timeout: request.admissionTimeoutSeconds,
          noone_joined_timeout: request.admissionTimeoutSeconds,
          // The provider's own ceiling, in case this server is gone when the limit is reached.
          in_call_recording_timeout: request.maximumMinutes * 60 + 60,
          in_call_not_recording_timeout: request.maximumMinutes * 60 + 60,
        },
      },
    });
    return createdSchema.parse(bot).id;
  }

  async leave(transportMeetingId: string): Promise<void> {
    try {
      await this.call('POST', `/api/v1/bot/${encodeURIComponent(transportMeetingId)}/leave_call/`);
    } catch (error) {
      if (error instanceof RecallError && (error.status === 404 || error.code === 'cannot_command_completed_bot')) return;
      throw error;
    }
  }

  async status(transportMeetingId: string): Promise<TransportStatus> {
    try {
      const bot = botSchema.parse(await this.call('GET', `/api/v1/bot/${encodeURIComponent(transportMeetingId)}/`));
      const known = bot.status_changes.map((change) => statusFromCode(change.code)).filter((status) => status !== undefined);
      // A fatal error is followed by "done", which would hide it.
      return known.includes('failed') ? 'failed' : (known.at(-1) ?? 'joining');
    } catch (error) {
      if (error instanceof RecallError && error.status === 404) return 'ended';
      throw error;
    }
  }

  async findLive(installationId: string): Promise<LiveTransportMeeting[]> {
    const query = new URLSearchParams({ metadata__meetbai_installation: installationId });
    for (const status of LIVE_STATUSES) query.append('status', status);
    const found: LiveTransportMeeting[] = [];
    let path: string | undefined = `/api/v1/bot/?${query.toString()}`;
    for (let page = 0; path !== undefined && page < MAX_PAGES; page += 1) {
      const list = listSchema.parse(await this.call('GET', path));
      for (const bot of list.results) {
        const occurrenceId = bot.metadata?.['meetbai_occurrence'];
        // Checked again here: the exact meaning of the metadata filter is not documented.
        if (bot.metadata?.['meetbai_installation'] === installationId && occurrenceId !== undefined) {
          found.push({ transportMeetingId: bot.id, occurrenceId });
        }
      }
      const next = list.next == null ? null : URL.parse(list.next);
      // Only the path is followed, so a response can never redirect our API key to another host.
      path = next === null ? undefined : `${next.pathname}${next.search}`;
    }
    return found;
  }

  async postChat(transportMeetingId: string, message: string): Promise<void> {
    await this.call('POST', `/api/v1/bot/${encodeURIComponent(transportMeetingId)}/send_chat_message/`, {
      body: { to: 'everyone', message: message.slice(0, MAX_CHAT_LENGTH) },
    });
  }

  /** A free, read-only request used by diagnostics. */
  async checkAccess(): Promise<void> {
    await this.call('GET', '/api/v1/bot/?status=in_call_recording');
  }

  private async call(method: string, path: string, options: { headers?: Record<string, string>; body?: unknown } = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.baseUrl), {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
        headers: {
          Authorization: `Token ${this.environment.RECALL_API_KEY}`,
          'Content-Type': 'application/json',
          ...options.headers,
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
    } catch (error) {
      throw new RecallError(error instanceof Error && error.name === 'TimeoutError' ? 'recall_timeout' : 'recall_unreachable', false);
    }
    const text = await response.text();
    if (response.ok) {
      try {
        return text === '' ? undefined : (JSON.parse(text) as unknown);
      } catch {
        // The parser's own message quotes the response.
        throw new RecallError('recall_unreadable', false);
      }
    }
    const code = /"code"\s*:\s*"(\w{1,60})"/.exec(text)?.[1];
    // 409 means the same request is still being processed, so asking again is correct.
    const isPermanent = response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status);
    const retryAfter = Number(response.headers.get('retry-after')) || (response.status === NO_CAPACITY ? 60 : 0);
    throw new RecallError(
      `recall_http_${response.status}`,
      isPermanent,
      response.status,
      code,
      retryAfter > 0 ? Math.min(retryAfter, 60) : undefined,
      // Recall.ai replays its own internal errors for an hour to requests with the same key.
      response.status === 500,
    );
  }
}

/** Carries a status and a code, never the response body, which can repeat what we sent. */
export class RecallError extends TransportError {
  constructor(
    message: string,
    permanent: boolean,
    readonly status?: number,
    readonly code?: string,
    retryAfterSeconds?: number,
    needsNewKey?: boolean,
  ) {
    super(message, permanent, retryAfterSeconds, needsNewKey);
  }
}
