import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.ts';
import { serveWeb } from './web.ts';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true }); // webhooks verify signatures on the raw body
  app.enableShutdownHooks();
  app.set('trust proxy', 1); // behind Traefik: the client address comes from X-Forwarded-For
  serveWeb(app);
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`bookclub-ops listening on http://localhost:${port}`);
}

bootstrap();
