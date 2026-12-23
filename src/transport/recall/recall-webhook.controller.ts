import { Controller, Headers, HttpCode, Inject, Post, type RawBodyRequest, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { ENVIRONMENT } from '../../configuration/configuration.module.js';
import type { LiveEnvironment } from '../../configuration/environment.js';
import { TransportEvents } from '../../meetings/transport-events.js';
import { parseRecallEvent } from './recall-events.js';
import { verifySignature } from './recall-signature.js';

/** Receives both dashboard status webhooks and the in-call events each bot is created with. */
@Controller('webhooks/recall')
export class RecallWebhookController {
  constructor(
    @Inject(ENVIRONMENT) private readonly environment: LiveEnvironment,
    private readonly events: TransportEvents,
  ) {}

  @Post()
  @HttpCode(204)
  async receive(@Req() request: RawBodyRequest<Request>, @Headers() headers: Record<string, string | undefined>): Promise<void> {
    const body = request.rawBody ?? Buffer.alloc(0);
    // Accounts created before December 2025 receive the same values under svix- names.
    const header = (name: string) => headers[`webhook-${name}`] ?? headers[`svix-${name}`];
    const messageId = verifySignature(
      { messageId: header('id'), timestamp: header('timestamp'), signature: header('signature'), body },
      this.environment.RECALL_WEBHOOK_SECRETS,
      new Date(),
    );
    if (messageId === undefined) throw new UnauthorizedException({ error: 'invalid_signature' });
    const event = parseRecallEvent(request.body);
    if (event !== undefined) await this.events.receive(messageId, event);
  }
}
