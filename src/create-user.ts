import 'dotenv/config';
import { AuthService } from './auth/auth.service.ts';
import { MarketCode, Role, Sector } from './generated/prisma/client.ts';
import { PrismaService } from './prisma/prisma.service.ts';

/**
 * Creates a user from the server console and prints a temporary password once:
 *   node dist/create-user.js <email> "<name>" <ADMIN|MANAGER|STAFF> [sector] [US,BR]
 * The person must change it on first login.
 */
const [email, name, role, sector, markets] = process.argv.slice(2);
const prisma = new PrismaService();

new AuthService(prisma)
  .createUser({
    email: email ?? '',
    name: name ?? '',
    role: role as Role,
    sector: sector ? (sector as Sector) : null,
    markets: markets ? (markets.split(',') as MarketCode[]) : [],
  })
  .then(({ user, temporaryPassword }) => {
    console.log(`created ${user.role} ${user.email}`);
    console.log(`temporary password (shown once): ${temporaryPassword}`);
  })
  .catch((e) => {
    console.error(e.response?.message ?? e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
