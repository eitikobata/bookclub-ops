import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  InternalServerErrorException,
  Logger,
  Post,
  RawBodyRequest,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { Prisma } from '../../generated/prisma/client.ts';
import { SupportService } from '../../support/support.service.ts';
import { InboundEventsService } from '../inbound-events.service.ts';
import { conversationFrom, conversationToFacts, snapshotId } from './reamaze.mapper.ts';

/** Re:amaze signs requests with X-Reamaze-Hmac-SHA256: base64 HMAC-SHA256 of the raw body. */
export function reamazeSignature(body: Buffer, secret: string) {
  return createHmac('sha256', secret).update(body).digest('base64');
}

function signatureMatches(body: Buffer, header: string, secret: string) {
  const expected = Buffer.from(reamazeSignature(body, secret));
  const given = Buffer.from(header.trim());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

@Controller('webhooks/reamaze')
export class ReamazeWebhookController {
  private readonly logger = new Logger(ReamazeWebhookController.name);

  constructor(
    private readonly inbound: InboundEventsService,
    private readonly support: SupportService,
  ) {}

  /**
   * Every delivery (conversation created, message added, status or tags changed) carries the
   * conversation, so it is applied as a snapshot: no dependency on event names, and an older
   * snapshot that arrives late is ignored by the support service.
   */
  @Post()
  @HttpCode(200)
  async handle(@Req() req: RawBodyRequest<Request>, @Headers('x-reamaze-hmac-sha256') signature?: string) {
    const secret = process.env.REAMAZE_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableException('Re:amaze webhooks are not configured');
    if (!signature || !req.rawBody) throw new BadRequestException('Missing signature or body');
    if (!signatureMatches(req.rawBody, signature, secret)) throw new UnauthorizedException('Invalid signature');

    let payload: unknown;
    let id: string;
    try {
      payload = JSON.parse(req.rawBody.toString('utf8'));
      id = snapshotId(conversationFrom(payload));
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }

    const result = await this.inbound.ingest(
      { provider: 'REAMAZE', externalId: id, type: 'conversation.snapshot', payload: payload as Prisma.InputJsonValue },
      async (p) => {
        const facts = conversationToFacts(conversationFrom(p));
        if (facts) await this.support.recordTicket(facts);
      },
    );
    if (result.status === 'FAILED') {
      this.logger.error(`Re:amaze snapshot ${id} failed: ${result.error}`);
      throw new InternalServerErrorException('Event processing failed');
    }
    return { received: true, status: result.status };
  }
}
