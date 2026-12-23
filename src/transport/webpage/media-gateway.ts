import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Logger } from 'pino';
import { type WebSocket, WebSocketServer } from 'ws';
import { ENVIRONMENT } from '../../configuration/configuration.module.js';
import type { LiveEnvironment } from '../../configuration/environment.js';
import { Database } from '../../database/database.js';
import { hashMediaToken } from '../../meetings/media-token.js';
import { MeetingSignals } from '../../meetings/meeting-signals.js';
import { LOGGER } from '../../observability/logger.js';
import { WebMediaChannel } from './web-media-channel.js';

const PATH = '/agent/media';
const MAX_MESSAGE_BYTES = 64 * 1024;
const HEARTBEAT_MILLISECONDS = 20_000;

/** Accepts the agent page's audio connection when it presents the token of an unfinished meeting. */
@Injectable()
export class MediaGateway implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
  private readonly answering = new WeakSet<WebSocket>();
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(
    @Inject(ENVIRONMENT) private readonly environment: LiveEnvironment,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly adapterHost: HttpAdapterHost,
    private readonly database: Database,
    private readonly signals: MeetingSignals,
  ) {}

  onApplicationBootstrap(): void {
    const httpServer = this.adapterHost.httpAdapter.getHttpServer() as Server;
    httpServer.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => socket.destroy());
      void this.authorize(request)
        .then((occurrenceId) => {
          if (occurrenceId === undefined) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            return;
          }
          this.server.handleUpgrade(request, socket, head, (webSocket) => this.accept(webSocket, occurrenceId));
        })
        .catch((error: unknown) => {
          this.logger.error({ error }, 'An audio connection could not be authorized');
          socket.destroy();
        });
    });
    this.heartbeat = setInterval(() => this.dropSilentSockets(), HEARTBEAT_MILLISECONDS).unref();
  }

  beforeApplicationShutdown(): void {
    clearInterval(this.heartbeat);
    for (const socket of this.server.clients) socket.terminate();
  }

  private async authorize(request: IncomingMessage): Promise<string | undefined> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const token = url.searchParams.get('token');
    if (url.pathname !== PATH || token === null || request.headers.origin !== this.environment.PUBLIC_BASE_URL) return undefined;
    const occurrence = await this.database
      .selectFrom('meeting_occurrence')
      .select('id')
      .where('media_token_hash', '=', hashMediaToken(token))
      .where('state', 'in', ['joining', 'awaiting_admission', 'active', 'degraded'])
      .executeTakeFirst();
    return occurrence?.id;
  }

  private accept(socket: WebSocket, occurrenceId: string): void {
    this.answering.add(socket);
    socket.on('pong', () => this.answering.add(socket));
    socket.on('error', (error) => this.logger.warn({ error, occurrenceId }, 'The audio connection failed'));
    this.signals.emit('mediaConnected', occurrenceId, new WebMediaChannel(socket));
  }

  private dropSilentSockets(): void {
    for (const socket of this.server.clients) {
      if (!this.answering.delete(socket)) socket.terminate();
      else socket.ping();
    }
  }
}
