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
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Request } from 'express';
import { verifyStandardWebhook, WebhookSignatureError } from '../standard-webhooks.ts';
import { GuruMappingError } from './guru.mapper.ts';
import { GuruService } from './guru.service.ts';

@Controller('webhooks/guru')
export class GuruWebhookController {
  private readonly logger = new Logger(GuruWebhookController.name);

  constructor(private readonly guru: GuruService) {}

  /**
   * Guru signs every delivery with Standard Webhooks (GURU_WEBHOOK_SECRET, the whsec_ key shown
   * on the webhook's page). Responses follow Guru's retry table: 401 for a bad signature and 422
   * for a body we cannot read are final; 500 when processing failed makes Guru try again, up to
   * 10 times, and the stored event is reprocessed on that retry.
   */
  @Post()
  @HttpCode(200)
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('webhook-id') id?: string,
    @Headers('webhook-timestamp') timestamp?: string,
    @Headers('webhook-signature') signature?: string,
  ) {
    const secret = process.env.GURU_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableException('Guru webhooks are not configured');
    if (!req.rawBody) throw new BadRequestException('Missing body');
    try {
      verifyStandardWebhook(secret, { id, timestamp, signature }, req.rawBody);
    } catch (e) {
      if (e instanceof WebhookSignatureError) throw new UnauthorizedException(e.message);
      throw e;
    }

    let result;
    try {
      result = await this.guru.deliver(id!, JSON.parse(req.rawBody.toString('utf8')));
    } catch (e) {
      if (e instanceof GuruMappingError || e instanceof SyntaxError) {
        throw new UnprocessableEntityException((e as Error).message);
      }
      throw e;
    }
    if (result.status === 'FAILED') {
      this.logger.error(`Guru delivery ${id} failed: ${result.error}`);
      throw new InternalServerErrorException('Event processing failed');
    }
    return { received: true, status: result.status };
  }
}

