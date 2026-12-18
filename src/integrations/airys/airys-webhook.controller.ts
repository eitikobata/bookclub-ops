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
import type { Request } from 'express';
import { Prisma } from '../../generated/prisma/client.ts';
import { SupportService } from '../../support/support.service.ts';
import { InboundEventsService } from '../inbound-events.service.ts';
import { verifyStandardWebhook, WebhookSignatureError } from '../standard-webhooks.ts';
import { airysPayloadFrom, airysToFacts } from './airys.mapper.ts';

@Controller('webhooks/airys')
export class AirysWebhookController {
  private readonly logger = new Logger(AirysWebhookController.name);

  constructor(
    private readonly inbound: InboundEventsService,
    private readonly support: SupportService,
  ) {}

  /**
   * Signed with Standard Webhooks (AIRYS_WEBHOOK_SECRET). The webhook-id is the delivery id, so
   * a redelivery of the same message is a DUPLICATE; snapshot order is handled by the support
   * service (older conversation versions are ignored).
   */
  @Post()
  @HttpCode(200)
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('webhook-id') id?: string,
    @Headers('webhook-timestamp') timestamp?: string,
    @Headers('webhook-signature') signature?: string,
  ) {
    const secret = process.env.AIRYS_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableException('Airys webhooks are not configured');
    if (!req.rawBody) throw new BadRequestException('Missing body');
    try {
      verifyStandardWebhook(secret, { id, timestamp, signature }, req.rawBody);
    } catch (e) {
      if (e instanceof WebhookSignatureError) throw new UnauthorizedException(e.message);
      throw e;
    }

    let payload;
    try {
      payload = airysPayloadFrom(JSON.parse(req.rawBody.toString('utf8')));
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }

    const result = await this.inbound.ingest(
      { provider: 'AIRYS', externalId: id!, type: payload.type, payload: payload as unknown as Prisma.InputJsonValue },
      async (p) => {
        await this.support.recordTicket(airysToFacts(airysPayloadFrom(p)));
      },
    );
    if (result.status === 'FAILED') {
      this.logger.error(`Airys delivery ${id} failed: ${result.error}`);
      throw new InternalServerErrorException('Event processing failed');
    }
    return { received: true, status: result.status };
  }
}
