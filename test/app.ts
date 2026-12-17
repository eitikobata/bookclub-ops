import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';

export const ADMIN_KEY = 'test-admin-key';
export const WEBHOOK_SECRET = 'whsec_test_secret';

/** Boots the real application (HTTP, queue worker, database) against the test database. */
export async function createTestApp() {
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? process.env.DATABASE_URL;
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.ADMIN_API_KEY = ADMIN_KEY;
  process.env.QUEUE_PREFIX = 'bookclub-test';
  // abortOnError: false makes a boot failure throw its real message instead of killing the worker
  const app: INestApplication = await NestFactory.create(AppModule, { rawBody: true, logger: false, abortOnError: false });
  await app.listen(0);
  const baseUrl = (await app.getUrl()).replace('[::1]', 'localhost');
  return { app, baseUrl, prisma: app.get(PrismaService) };
}
