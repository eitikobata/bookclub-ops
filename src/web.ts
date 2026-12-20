import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The console's static build (web/dist), served by the API on the same origin under /app/. */
export function serveWeb(app: NestExpressApplication, dir = join(process.cwd(), 'web', 'dist')) {
  if (!existsSync(join(dir, 'index.html'))) {
    new Logger('Web').warn(`no console build at ${dir}; /app/ is not served`);
    return;
  }
  app.useStaticAssets(dir, { prefix: '/app/', index: 'index.html', maxAge: '1h' });
}
