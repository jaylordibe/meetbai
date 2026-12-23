import { NestFactory } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Logger } from 'pino';
import { AuthorizationModule } from '../authorization/authorization.module.js';
import { agentDisplayName } from '../authorization/audience.js';
import { ConfigurationModule } from '../configuration/configuration.module.js';
import type { Environment } from '../configuration/environment.js';
import { ConversationModule } from '../conversation/conversation.module.js';
import { Database } from '../database/database.js';
import { DatabaseModule } from '../database/database.module.js';
import { isFinished } from '../meetings/lifecycle.js';
import { MeetingsModule } from '../meetings/meetings.module.js';
import { Occurrences } from '../meetings/occurrences.js';
import { TransportEvents } from '../meetings/transport-events.js';
import { FrameworkLogger } from '../observability/logger.js';
import { ObservabilityModule } from '../observability/observability.module.js';
import { SimulatedRoom } from '../transport/simulated/simulated-room.js';
import { SimulatedTransport } from '../transport/simulated/simulated-transport.js';
import { TransportModule } from '../transport/transport.module.js';
import { CONSOLE_TRANSPORT, MeetingControl } from './meetings.js';
import { OperatorError } from './organization.js';
import { printable } from './terminal.js';

const HELP = `Type "Name: what they say". Other lines:
  /join Name        someone enters        /leave Name       someone leaves
  /chat Name: text  meeting chat          /quit             end the meeting
`;
const REPLY_WAIT_MILLISECONDS = 400;

/** Runs one meeting in the terminal with the real conversation engine and no provider. */
export async function simulateMeeting(
  environment: Environment,
  logger: Logger,
  actor: string,
  seriesSlug: string,
  input: Readable,
  output: Writable,
): Promise<void> {
  if (environment.MODE === 'live') {
    throw new OperatorError('In live mode, what you type here would become evidence for real meetings. Simulate with MODE=simulated and another database.');
  }
  const offline: Environment = { ...environment, MODE: 'simulated' };
  const application = await NestFactory.createApplicationContext(
    {
      module: class SimulationModule {},
      imports: [
        ConfigurationModule.with(offline),
        ObservabilityModule.with(logger),
        DatabaseModule,
        AuthorizationModule,
        MeetingsModule,
        TransportModule.for('simulated'),
        ConversationModule,
      ],
    },
    { logger: new FrameworkLogger(logger), abortOnError: false },
  );
  const database = application.get(Database);
  const occurrences = application.get(Occurrences);
  try {
    await endAbandoned(occurrences, offline.MAX_MEETING_MINUTES);
    const { id, created } = await new MeetingControl(database, actor).start(seriesSlug, CONSOLE_TRANSPORT);
    if (!created) throw new OperatorError(`That room already has a meeting: ${id}. Stop it with "meeting stop ${id}".`);
    try {
      await converse(application.get(SimulatedTransport), application.get(TransportEvents), occurrences, database, id, input, output);
    } finally {
      await occurrences.apply(id, 'leave_started', 'requested');
      await occurrences.apply(id, 'ended', 'requested');
    }
    output.write(`Meeting ${id} ended.\n`);
  } finally {
    await application.close();
  }
}

async function converse(
  transport: SimulatedTransport,
  events: TransportEvents,
  occurrences: Occurrences,
  database: Database,
  occurrenceId: string,
  input: Readable,
  output: Writable,
): Promise<void> {
  const { agent_name: agentName } = await database.selectFrom('organization').select('agent_name').executeTakeFirstOrThrow();
  const transportMeetingId = `console-${occurrenceId}`;
  const room = new SimulatedRoom();
  room.onOutput = (kind, text) => output.write(`${printable(kind === 'voice' ? `${agentName}: ${text}` : `[chat] ${agentDisplayName(agentName)}: ${text}`)}\n`);
  const about = (name: string) => ({
    occurrenceId,
    transportMeetingId,
    at: new Date(),
    participant: { id: name, displayName: name },
  });
  const present = new Set<string>();
  const setPresence = async (name: string, isPresent: boolean) => {
    if (present.has(name) === isPresent) return;
    if (isPresent) present.add(name);
    else present.delete(name);
    await events.receive(randomUUID(), { ...about(name), type: 'presence', present: isPresent });
  };

  await occurrences.apply(occurrenceId, 'join_started');
  await transport.open(occurrenceId, transportMeetingId, room);
  await waitUntil(() => room.presences.length > 0 && !['speaking', 'thinking'].includes(room.presences.at(-1) ?? ''));
  output.write(HELP);

  for await (const line of createInterface({ input })) {
    const [, command, rest = ''] = /^\/(\w+)\s*(.*)$/.exec(line.trim()) ?? [];
    const [, name = '', text = ''] = /^([^:]{1,60}):\s*(.+)$/.exec(command === undefined ? line.trim() : rest) ?? [];
    if (command === 'quit') return;
    if ((command === 'join' || command === 'leave') && rest !== '') await setPresence(rest, command === 'join');
    else if (command === 'chat' && text !== '') {
      await setPresence(name, true);
      await events.receive(randomUUID(), { ...about(name), type: 'chat', text });
    } else if (command === undefined && text !== '') {
      await setPresence(name, true);
      await events.receive(randomUUID(), { ...about(name), type: 'speech', speaking: true });
      room.say(text);
      await events.receive(randomUUID(), { ...about(name), type: 'speech', speaking: false });
    } else if (line.trim() !== '') output.write(HELP);
    // Gives a reply time to arrive, so piped input reads like a conversation.
    await new Promise((resolve) => setTimeout(resolve, REPLY_WAIT_MILLISECONDS));
    if (room.isClosed) return;
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
}

/** A terminal that was killed cannot end its own meeting, so the next one does. */
async function endAbandoned(occurrences: Occurrences, maximumMinutes: number): Promise<void> {
  for (const occurrence of await occurrences.live(CONSOLE_TRANSPORT)) {
    const isOverdue = Date.now() - occurrence.requested_at.getTime() > maximumMinutes * 60_000;
    if (isOverdue && !isFinished(occurrence.state)) await occurrences.apply(occurrence.id, 'ended', 'abandoned');
  }
}
