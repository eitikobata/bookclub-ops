import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// `prisma generate` needs no database, so a missing DATABASE_URL must not break `npm install`.
// Commands that touch the database (migrate, seed) still fail with a clear error without it.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx src/seed.ts',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
});
