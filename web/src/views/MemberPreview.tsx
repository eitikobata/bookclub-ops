import type { CustomerCard } from '../api';
import { amount, day } from '../labels';

const PACKAGE: Record<string, string> = {
  LABEL_CREATED: 'Being packed',
  IN_TRANSIT: 'On its way',
  DELIVERED: 'Delivered',
  RETURNED: 'Came back to us: we are sending it again',
  LOST: 'Lost by the carrier: we are sending it again',
  CANCELED: 'Canceled',
};

/**
 * What the member sees in their area: the same data as the team's card, in the member's words.
 * Showing both side by side is the point: every answer support gives should match this page.
 */
export function MemberPreview({ card }: { card: CustomerCard }) {
  const first = card.name.split(' ')[0];
  const active = card.subscriptions.filter((s) => s.status !== 'CANCELED');
  const next = card.waiting[0];
  const addr = card.address.latest;
  const blocked = !card.address.shippable;
  const lateCharge = card.subscriptions.some((s) => s.status === 'PAST_DUE');

  return (
    <div className="member">
      <p className="member-hello">Hello, {first}</p>
      {lateCharge && (
        <p className="member-alert">We could not charge your card. Update it to keep your books coming.</p>
      )}
      {blocked && <p className="member-alert">We need your full address to send your next book.</p>}

      <section>
        <h3>Your clubs</h3>
        {active.length ? (
          <ul className="plain">
            {active.map((s) => (
              <li key={s.id}>
                <strong>{s.club}</strong>
                <span className="kind">
                  {amount(s.priceCents, card.currency)} {s.interval === 'YEAR' ? 'a year' : 'a month'}
                  {s.paidThrough ? `, paid through ${day(s.paidThrough)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p>You have no active club. Come back anytime.</p>
        )}
      </section>

      <section>
        <h3>Your next book</h3>
        <p>
          {next
            ? `${next.title ?? 'To be announced soon'}${next.club ? ` (${next.club})` : ''}. ${next.status === 'BACKORDER' ? 'It is on its way to our warehouse; we will ship as soon as it arrives.' : next.status === 'RESERVED' ? 'Your copy is set aside.' : 'We will tell you the title before it ships.'}`
            : 'Nothing waiting right now.'}
        </p>
      </section>

      <section>
        <h3>Your packages</h3>
        {card.shipments.length ? (
          <ul className="plain">
            {card.shipments.slice(0, 4).map((s) => (
              <li key={s.id}>
                {s.titles.join(', ') || 'Package'}: {PACKAGE[s.status] ?? s.status}
                <span className="kind">
                  Sent {day(s.createdAt)}
                  {s.tracking ? `, tracking ${s.tracking}` : ''}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p>Your first package is on the way soon.</p>
        )}
      </section>

      <section>
        <h3>Shipping to</h3>
        <p>{addr ? `${addr.line1}${addr.line2 ? `, ${addr.line2}` : ''}, ${addr.city} ${addr.region} ${addr.postalCode}` : 'No address yet.'}</p>
      </section>
    </div>
  );
}
