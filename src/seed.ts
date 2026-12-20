import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { personasEnabled, seedPersonas } from './demo/personas.ts';
import { seedDemo } from './demo/seed-data.ts';
import { PrismaClient } from './generated/prisma/client.ts';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

seedDemo(prisma)
  .then(async (counts) => console.log('seed done', { ...counts, personas: personasEnabled() ? await seedPersonas(prisma) : 0 }))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
