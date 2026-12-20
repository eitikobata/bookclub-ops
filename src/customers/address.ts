import type { Db } from '../inventory/inventory.service.ts';
import { clock } from '../common/clock.ts';
import { resolveBySystem } from '../incidents/incidents.service.ts';

export interface PostalAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null; // ISO 3166-1 alpha-2
}

/** Minimum a carrier needs. US addresses also need a state. */
export function isShippable(a: PostalAddress): boolean {
  const filled = (v: string | null) => !!v && v.trim().length > 0;
  if (!filled(a.line1) || !filled(a.city) || !filled(a.postalCode) || !filled(a.country)) return false;
  if (a.country!.toUpperCase() === 'US' && !filled(a.region)) return false;
  return true;
}

/** Stores the address only if it differs from the customer's latest one. */
export async function recordAddress(db: Db, customerId: string, a: PostalAddress, actorName = 'System') {
  const norm = (v: string | null) => v?.trim() ?? '';
  const latest = await db.address.findFirst({ where: { customerId }, orderBy: { createdAt: 'desc' } });
  const same =
    latest &&
    norm(latest.line1) === norm(a.line1) &&
    norm(latest.line2) === norm(a.line2) &&
    norm(latest.city) === norm(a.city) &&
    norm(latest.region) === norm(a.region) &&
    norm(latest.postalCode) === norm(a.postalCode) &&
    norm(latest.country).toUpperCase() === norm(a.country).toUpperCase();
  if (same) return latest;

  const valid = isShippable(a);
  const created = await db.address.create({
    data: {
      customerId,
      line1: norm(a.line1),
      line2: a.line2?.trim() || null,
      city: norm(a.city),
      region: norm(a.region),
      postalCode: norm(a.postalCode),
      country: norm(a.country).toUpperCase(),
      valid,
      validatedAt: clock.now(),
    },
  });
  // A shippable address removes the cause: held shipments go out, and the customer's other
  // problems caused by the bad address (a returned package, the contact about it) are closed.
  if (valid) await resolveBySystem(db, { causeCode: 'ADDRESS_INVALID', customerId }, 'Valid address on file', actorName);
  return created;
}

/** The address a package goes to: the latest shippable one. */
export function shippingAddress(db: Db, customerId: string) {
  return db.address.findFirst({ where: { customerId, valid: true }, orderBy: { createdAt: 'desc' } });
}
