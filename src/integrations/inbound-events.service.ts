import { Injectable } from '@nestjs/common';
import { Prisma, Provider } from '../generated/prisma/client.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

export interface InboundEventInput {
  provider: Provider;
  externalId: string; // the event id in the source system (e.g. Stripe's evt_...)
  type: string;
  payload: Prisma.InputJsonValue;
}

export type IngestResult =
  | { status: 'PROCESSED'; eventId: string }
  | { status: 'DUPLICATE'; eventId: string }
  | { status: 'FAILED'; eventId: string; error: string };

/**
 * Single entry point for every webhook (Stripe, Guru, Re:amaze, Airys).
 * Idempotent: the UNIQUE (provider, externalId) constraint lets exactly one delivery
 * claim an event. A failed event keeps its error and is retried on the next delivery.
 */
@Injectable()
export class InboundEventsService {
  constructor(private readonly prisma: PrismaService) {}

  async ingest(input: InboundEventInput, handler: (payload: unknown) => Promise<void>): Promise<IngestResult> {
    const claimed = await this.claim(input);
    if (!claimed) {
      const existing = await this.prisma.inboundEvent.findUniqueOrThrow({
        where: { provider_externalId: { provider: input.provider, externalId: input.externalId } },
      });
      return { status: 'DUPLICATE', eventId: existing.id };
    }

    try {
      await handler(input.payload);
      await this.prisma.inboundEvent.update({
        where: { id: claimed.id },
        data: { processedAt: new Date(), error: null },
      });
      return { status: 'PROCESSED', eventId: claimed.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.prisma.inboundEvent.update({ where: { id: claimed.id }, data: { error: message } });
      return { status: 'FAILED', eventId: claimed.id, error: message };
    }
  }

  /** Returns null when another delivery already owns the event. */
  private async claim(input: InboundEventInput) {
    try {
      return await this.prisma.inboundEvent.create({
        data: { provider: input.provider, externalId: input.externalId, type: input.type, payload: input.payload },
      });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
      // Already stored. Only a previously failed event can be reclaimed; the filtered update is atomic.
      const retaken = await this.prisma.inboundEvent.updateMany({
        where: { provider: input.provider, externalId: input.externalId, processedAt: null, error: { not: null } },
        data: { error: null, payload: input.payload },
      });
      if (retaken.count === 0) return null;
      return this.prisma.inboundEvent.findUniqueOrThrow({
        where: { provider_externalId: { provider: input.provider, externalId: input.externalId } },
      });
    }
  }
}
