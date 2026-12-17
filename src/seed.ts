import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { seedDemo } from './demo/seed-data.ts';
import { PrismaClient } from './generated/prisma/client.ts';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

seedDemo(prisma)
  .then((counts) => console.log('seed done', counts))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
