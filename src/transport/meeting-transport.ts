export interface JoinRequest {
  occurrenceId: string;
  installationId: string;
  conferenceUrl: string;
  displayName: string;
  /** Repeating a join with the same key must not put a second agent in the room. */
  joinKey: string;
  mediaToken: string;
  maximumMinutes: number;
  admissionTimeoutSeconds: number;
}

export type TransportStatus = 'joining' | 'awaiting_admission' | 'active' | 'ended' | 'failed';

export interface LiveTransportMeeting {
  transportMeetingId: string;
  occurrenceId: string;
}

export class TransportError extends Error {
  constructor(
    message: string,
    /** Permanent failures are not retried. Everything else may have succeeded on the provider's side. */
    readonly permanent: boolean,
    readonly retryAfterSeconds?: number,
    /** The provider remembers this failure for the key, so only a new key can succeed. */
    readonly needsNewKey = false,
  ) {
    super(message);
  }
}

/** Puts the agent in a meeting room and takes it out. Implemented once per meeting provider. */
export abstract class MeetingTransport {
  abstract readonly name: string;
  /** The company that receives the meeting, as named to the people in it. */
  abstract readonly processorName: string;
  abstract join(request: JoinRequest): Promise<string>;
  /** Succeeds when the agent is already gone. */
  abstract leave(transportMeetingId: string): Promise<void>;
  abstract status(transportMeetingId: string): Promise<TransportStatus>;
  /** Agents of this installation the provider still holds, whether or not we remember them. */
  abstract findLive(installationId: string): Promise<LiveTransportMeeting[]>;
  abstract postChat(transportMeetingId: string, message: string): Promise<void>;
}
