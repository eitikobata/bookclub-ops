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
} from '@nestjs/common';
import type { Request } from 'express';
import Stripe from 'stripe';
import { BillingService } from '../../billing/billing.service.ts';
import { InboundEventsService } from '../inbound-events.service.ts';
import { invoiceToFacts, subscriptionToCancellation } from './stripe.mapper.ts';

@Controller('webhooks/stripe')
export class StripeWebhookController {
  private readonly logger = new Logger(StripeWebhookController.name);

  constructor(
    private readonly inbound: InboundEventsService,
    private readonly billing: BillingService,
  ) {}

  /**
   * Responses follow Stripe's retry rules:
   * 400 bad signature (never retried usefully), 200 processed or duplicate,
   * 500 handler failed (Stripe retries, and a failed event can be reprocessed).
   */
  @Post()
  @HttpCode(200)
  async handle(@Req() req: RawBodyRequest<Request>, @Headers('stripe-signature') signature?: string) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableException('Stripe webhooks are not configured');
    if (!signature || !req.rawBody) throw new BadRequestException('Missing signature or body');

    let event: Stripe.Event;
    try {
      event = Stripe.webhooks.constructEvent(req.rawBody, signature, secret);
    } catch {
      throw new BadRequestException('Invalid signature');
    }

    const result = await this.inbound.ingest(
      { provider: 'STRIPE', externalId: event.id, type: event.type, payload: JSON.parse(req.rawBody.toString('utf8')) },
      () => this.dispatch(event),
    );

    if (result.status === 'FAILED') {
      this.logger.error(`Stripe event ${event.id} (${event.type}) failed: ${result.error}`);
      throw new InternalServerErrorException('Event processing failed');
    }
    return { received: true, status: result.status };
  }

  private async dispatch(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case 'invoice.paid':
        await this.billing.recordPaidInvoice(invoiceToFacts(event.data.object));
        return;
      case 'invoice.payment_failed':
        await this.billing.recordFailedInvoice(invoiceToFacts(event.data.object));
        return;
      case 'customer.subscription.deleted':
        await this.billing.recordCancellation(subscriptionToCancellation(event.data.object));
        return;
      default:
        // Stored for the audit trail, nothing to do.
        return;
    }
  }
}
