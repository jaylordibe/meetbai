import { z } from 'zod';
import type { TransportEvent } from '../../meetings/transport-events.js';
import type { TransportStatus } from '../meeting-transport.js';

/** Recall.ai adds codes without notice, so anything unlisted is ignored instead of rejected. */
const STATUS_BY_CODE: Record<string, TransportStatus> = {
  joining_call: 'joining',
  in_waiting_room: 'awaiting_admission',
  in_call_not_recording: 'active',
  recording_permission_allowed: 'active',
  recording_permission_denied: 'active',
  in_call_recording: 'active',
  call_ended: 'ended',
  done: 'ended',
  fatal: 'failed',
};

export const statusFromCode = (code: string): TransportStatus | undefined => STATUS_BY_CODE[code];

const botSchema = z.object({ id: z.string(), metadata: z.object({ meetbai_occurrence: z.uuid() }) });

const statusSchema = z.object({
  event: z.string().startsWith('bot.'),
  data: z.object({
    data: z.object({ code: z.string(), sub_code: z.string().nullish(), updated_at: z.coerce.date() }),
    bot: botSchema,
  }),
});

const participantSchema = z.object({
  event: z.string().startsWith('participant_events.'),
  data: z.object({
    data: z.object({
      participant: z.object({ id: z.number(), name: z.string().nullish() }),
      timestamp: z.object({ absolute: z.coerce.date() }),
      data: z.object({ text: z.string().max(10_000) }).nullish(),
    }),
    bot: botSchema,
  }),
});

/** Translates a verified payload. Undefined means "authentic, but nothing this product acts on". */
export function parseRecallEvent(payload: unknown): TransportEvent | undefined {
  const status = statusSchema.safeParse(payload);
  if (status.success) {
    const { bot, data } = status.data.data;
    const transportStatus = statusFromCode(data.code);
    if (transportStatus === undefined) return undefined;
    return { ...identify(bot, data.updated_at), type: 'status', status: transportStatus, reason: data.sub_code ?? null };
  }
  const participant = participantSchema.safeParse(payload);
  if (!participant.success) return undefined;
  const { bot, data } = participant.data.data;
  const common = {
    ...identify(bot, data.timestamp.absolute),
    participant: { id: String(data.participant.id), displayName: data.participant.name?.trim() || 'Unnamed participant' },
  };
  switch (participant.data.event) {
    case 'participant_events.join':
    case 'participant_events.update':
      return { ...common, type: 'presence', present: true };
    case 'participant_events.leave':
      return { ...common, type: 'presence', present: false };
    case 'participant_events.speech_on':
      return { ...common, type: 'speech', speaking: true };
    case 'participant_events.speech_off':
      return { ...common, type: 'speech', speaking: false };
    case 'participant_events.chat_message':
      return data.data == null ? undefined : { ...common, type: 'chat', text: data.data.text };
    default:
      return undefined;
  }
}

const identify = (bot: z.infer<typeof botSchema>, at: Date) => ({
  occurrenceId: bot.metadata.meetbai_occurrence,
  transportMeetingId: bot.id,
  at,
});
