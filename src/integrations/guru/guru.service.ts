import { Injectable } from '@nestjs/common';
import { BillingService } from '../../billing/billing.service.ts';
import { Prisma } from '../../generated/prisma/client.ts';
import { PrismaService } from '../../prisma/prisma.service.ts';
import { InboundEventsService, type IngestResult } from '../inbound-events.service.ts';
import { cancelCauseFrom, guruPayloadFrom, guruToAction } from './guru.mapper.ts';

/**
 * One verified Guru delivery, start to finish: stored once by its webhook-id (Guru keeps the
 * same id across retries), then translated into billing facts. The HTTP controller calls it
 * after checking the signature; the demo's simulator calls it for the Brazilian market, so
 * every simulated BR subscription goes through the same translation a real one would.
 */
@Injectable()
export class GuruService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inbound: InboundEventsService,
    private readonly billing: BillingService,
  ) {}

  async deliver(webhookId: string, body: unknown): Promise<IngestResult> {
    const payload = guruPayloadFrom(body);
    const type = payload.webhook_type === 'subscription' ? `subscription.${payload.last_status}` : payload.webhook_type;
    // api_token is a credential Guru still sends in the body; it never goes into our database.
    const { api_token: _token, ...stored } = body as Record<string, unknown>;
    return this.inbound.ingest(
      { provider: 'GURU', externalId: webhookId, type, payload: stored as Prisma.InputJsonValue },
      () => this.apply(payload),
    );
  }

  private async apply(payload: ReturnType<typeof guruPayloadFrom>) {
    const action = guruToAction(payload);
    switch (action.kind) {
      case 'PAID':
        await this.billing.recordPaidInvoice(action.facts);
        return;
      case 'FAILED':
        await this.billing.recordFailedInvoice(action.facts);
        return;
      case 'CANCELED': {
        const causes = await this.prisma.cause.findMany({ select: { code: true, description: true } });
        await this.billing.recordCancellation({ ...action.facts, causeCode: cancelCauseFrom(action.reason, action.afterFailedCharge, causes) });
        return;
      }
      case 'IGNORED':
        return; // stored for the audit trail
    }
  }
}
