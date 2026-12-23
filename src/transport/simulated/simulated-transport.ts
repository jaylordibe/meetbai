import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MeetingSignals } from '../../meetings/meeting-signals.js';
import { TransportEvents } from '../../meetings/transport-events.js';
import { type JoinRequest, type LiveTransportMeeting, MeetingTransport, type TransportStatus } from '../meeting-transport.js';
import { SimulatedRoom } from './simulated-room.js';

/** Admits the agent to an in-memory room at once. Contacts nothing. */
@Injectable()
export class SimulatedTransport extends MeetingTransport {
  readonly name = 'simulated';
  readonly processorName = 'a local simulation';
  private readonly rooms = new Map<string, { occurrenceId: string; room: SimulatedRoom }>();

  constructor(
    private readonly events: TransportEvents,
    private readonly signals: MeetingSignals,
  ) {
    super();
  }

  async join(request: JoinRequest): Promise<string> {
    const transportMeetingId = `simulated-${request.joinKey}`;
    if (!this.rooms.has(transportMeetingId)) await this.open(request.occurrenceId, transportMeetingId);
    return transportMeetingId;
  }

  async open(occurrenceId: string, transportMeetingId: string, room = new SimulatedRoom()): Promise<SimulatedRoom> {
    this.rooms.set(transportMeetingId, { occurrenceId, room });
    await this.events.receive(randomUUID(), {
      type: 'status',
      occurrenceId,
      transportMeetingId,
      at: new Date(),
      status: 'active',
      reason: null,
    });
    this.signals.emit('mediaConnected', occurrenceId, room);
    return room;
  }

  roomOf(occurrenceId: string): SimulatedRoom | undefined {
    return [...this.rooms.values()].find((entry) => entry.occurrenceId === occurrenceId)?.room;
  }

  leave(transportMeetingId: string): Promise<void> {
    this.rooms.delete(transportMeetingId);
    return Promise.resolve();
  }

  status(transportMeetingId: string): Promise<TransportStatus> {
    return Promise.resolve(this.rooms.has(transportMeetingId) ? 'active' : 'ended');
  }

  findLive(): Promise<LiveTransportMeeting[]> {
    return Promise.resolve(
      [...this.rooms].map(([transportMeetingId, { occurrenceId }]) => ({ transportMeetingId, occurrenceId })),
    );
  }

  postChat(transportMeetingId: string, message: string): Promise<void> {
    this.rooms.get(transportMeetingId)?.room.receiveChat(message);
    return Promise.resolve();
  }
}
