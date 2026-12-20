import { randomBytes } from 'node:crypto';
import { MarketCode, PrismaClient, Role, Sector } from '../generated/prisma/client.ts';
import { hashPassword } from '../auth/password.ts';

/**
 * One persona per point of view, so a visitor of the demo can switch roles from a picker and
 * see exactly what that role sees. No persona is an admin: the picker never gives user
 * management. Personas exist only where DEMO_PERSONAS=true (the demo environment).
 */
export const PERSONAS: { email: string; name: string; role: Role; sector?: Sector; markets?: MarketCode[] }[] = [
  { email: 'management@personas.demo', name: 'Management', role: 'MANAGER' },
  { email: 'support-us@personas.demo', name: 'Support (US)', role: 'STAFF', sector: 'SUPPORT', markets: ['US'] },
  { email: 'support-br@personas.demo', name: 'Support (BR)', role: 'STAFF', sector: 'SUPPORT', markets: ['BR'] },
  { email: 'logistics@personas.demo', name: 'Logistics', role: 'STAFF', sector: 'LOGISTICS' },
  { email: 'finance@personas.demo', name: 'Finance', role: 'STAFF', sector: 'FINANCE' },
  { email: 'commercial@personas.demo', name: 'Commercial', role: 'STAFF', sector: 'COMMERCIAL' },
  { email: 'registration@personas.demo', name: 'Registration', role: 'STAFF', sector: 'REGISTRATION' },
];

export const personasEnabled = () => process.env.DEMO_PERSONAS === 'true';

/** Idempotent. Personas get a random password nobody knows: they are entered only from the picker. */
export async function seedPersonas(prisma: PrismaClient) {
  for (const p of PERSONAS) {
    const data = { name: p.name, role: p.role, sector: p.sector ?? null, markets: p.markets ?? [], isPersona: true, active: true, mustChangePassword: false };
    await prisma.user.upsert({
      where: { email: p.email },
      update: data,
      create: { ...data, email: p.email, passwordHash: await hashPassword(randomBytes(32).toString('base64url')) },
    });
  }
  return PERSONAS.length;
}
