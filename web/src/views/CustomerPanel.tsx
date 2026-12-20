import { useState } from 'react';
import type { CustomerCard } from '../api';
import { useConsole } from '../context';
import { amount, day, KIND, REASON, SECTOR, STATUS } from '../labels';
import { useApi } from '../useApi';
import { AddressForm } from './AddressForm';
import { AskForm, AskList } from './Handoffs';
import { MemberPreview } from './MemberPreview';

const WORD: Record<string, string> = {
  ACTIVE: 'Active',
  PAST_DUE: 'Payment overdue',
  CANCELED: 'Canceled',
  SUCCEEDED: 'Paid',
  FAILED: 'Declined',
  REFUNDED: 'Refunded',
  CHARGE: 'Charge',
  REFUND: 'Refund',
  LABEL_CREATED: 'Label created',
  IN_TRANSIT: 'In transit',
  DELIVERED: 'Delivered',
  RETURNED: 'Returned',
  LOST: 'Lost',
  PENDING: 'Waiting for its cycle',
  RESERVED: 'Copy reserved',
  BACKORDER: 'Waiting for stock',
  OPEN: 'Open',
  MONTH: 'monthly',
  YEAR: 'yearly',
};
const w = (v: string) => WORD[v] ?? v;
const TICKET: Record<string, string> = { OPEN: 'Waiting on us', PENDING: 'Waiting on the customer', RESOLVED: 'Resolved' };

/**
 * Everything about one customer in one place: what they pay, what they are waiting for, what
 * went wrong and who is fixing it. The answer to "where is my book?" without opening four tools.
 */
export function CustomerPanel({ id }: { id: string }) {
  const { version, changed, openProblem } = useConsole();
  const { data, error } = useApi<CustomerCard>(`/customers/${id}`, version);
  const [editing, setEditing] = useState(false);
  const [asMember, setAsMember] = useState(false);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading…</p>;

  const open = data.problems.filter((p) => p.status !== 'RESOLVED');
  const addr = data.address.latest;

  return (
    <article className="record">
      <header>
        <p className="period">
          Customer in {data.market === 'US' ? 'the US' : 'Brazil'}
          {data.since ? ` since ${day(data.since)}` : ''}
        </p>
        <h2>{data.name}</h2>
        <p className="sub">{data.email}</p>
        <p>{open.length ? `${open.length} open ${open.length === 1 ? 'problem' : 'problems'}.` : 'No open problems.'}</p>
        <div className="actions">
          <button type="button" aria-pressed={asMember} onClick={() => setAsMember(!asMember)}>
            {asMember ? 'Back to the team view' : 'See what the member sees'}
          </button>
          {!asMember && <AskForm customerId={data.id} />}
        </div>
      </header>

      {asMember ? (
        <MemberPreview card={data} />
      ) : (
      <>
      <AskList box="inbox" customerId={data.id} title="Asks about this customer" />

      {open.length > 0 && (
        <section aria-labelledby="c-open">
          <h3 id="c-open">Open problems</h3>
          <ul className="plain">
            {open.map((p) => (
              <li key={p.id}>
                <button type="button" className="link" onClick={() => openProblem(p.id)}>
                  {p.causeDescription}
                </button>
                <span className="kind">
                  {STATUS[p.status]}, {SECTOR[p.ownerSector].toLowerCase()} owns it
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="c-address">
        <h3 id="c-address">Address</h3>
        {addr ? (
          <p>
            {addr.line1}
            {addr.line2 ? `, ${addr.line2}` : ''}, {addr.city}
            {addr.region ? ` ${addr.region}` : ''} {addr.postalCode}, {addr.country}
            <br />
            {addr.valid ? <span className="muted">A carrier can ship here.</span> : <span className="error-text">Incomplete: shipments are on hold.</span>}
          </p>
        ) : (
          <p className="error-text">No address on file: shipments are on hold.</p>
        )}
        {data.can.editAddress &&
          (editing ? (
            <AddressForm customerId={data.id} market={data.market} current={addr} onSaved={changed} />
          ) : (
            <button type="button" onClick={() => setEditing(true)}>
              {addr ? 'Correct the address' : 'Add an address'}
            </button>
          ))}
      </section>

      <section aria-labelledby="c-subs">
        <h3 id="c-subs">Subscriptions</h3>
        {data.subscriptions.length ? (
          <ul className="plain">
            {data.subscriptions.map((s) => (
              <li key={s.id}>
                <strong>{s.club}</strong>, {w(s.interval)} at {amount(s.priceCents, data.currency)}: {w(s.status)}
                <span className="kind">
                  {s.canceledAt ? `canceled ${day(s.canceledAt)}` : s.paidThrough ? `paid through ${day(s.paidThrough)}` : `since ${day(s.startedAt)}`}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">No subscriptions.</p>
        )}
      </section>

      {data.waiting.length > 0 && (
        <section aria-labelledby="c-waiting">
          <h3 id="c-waiting">Waiting to be shipped</h3>
          <ul className="plain">
            {data.waiting.map((e) => (
              <li key={e.id}>
                {e.title ?? 'Title to be announced'}
                {e.club ? `, ${e.club} cycle ${e.cycle}` : ''}
                <span className="kind">{w(e.status)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="c-ship">
        <h3 id="c-ship">Packages</h3>
        {data.shipments.length ? (
          <table className="data compact">
            <tbody>
              {data.shipments.map((s) => (
                <tr key={s.id}>
                  <td>{day(s.createdAt)}</td>
                  <td>
                    {s.titles.join(', ') || 'Package'}
                    {s.reship && <span className="kind">sent again</span>}
                  </td>
                  <td>{w(s.status)}</td>
                  <td className="muted">{[s.carrier, s.tracking].filter(Boolean).join(' ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="empty">Nothing shipped yet.</p>
        )}
      </section>

      <section aria-labelledby="c-pay">
        <h3 id="c-pay">Payments</h3>
        {data.payments.length ? (
          <table className="data compact">
            <tbody>
              {data.payments.map((p) => (
                <tr key={p.id}>
                  <td>{day(p.at)}</td>
                  <td>{w(p.kind)}</td>
                  <td className={p.status === 'FAILED' ? 'error-text' : undefined}>{w(p.status)}</td>
                  <td>{amount(p.amountCents, p.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="empty">No payments.</p>
        )}
      </section>

      <section aria-labelledby="c-tickets">
        <h3 id="c-tickets">Conversations</h3>
        {data.tickets.length ? (
          <ul className="plain">
            {data.tickets.map((t) => (
              <li key={t.id}>
                {day(t.openedAt)}: {REASON[t.reason] ?? t.reason}
                <span className="kind">{TICKET[t.status] ?? t.status}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">The customer has not written in.</p>
        )}
      </section>

      {data.problems.length > open.length && (
        <section aria-labelledby="c-history">
          <h3 id="c-history">Solved problems</h3>
          <ul className="plain">
            {data.problems
              .filter((p) => p.status === 'RESOLVED')
              .map((p) => (
                <li key={p.id}>
                  <button type="button" className="link" onClick={() => openProblem(p.id)}>
                    {p.causeDescription}
                  </button>
                  <span className="kind">
                    {KIND[p.kind] ?? p.kind}, {day(p.at)}
                  </span>
                </li>
              ))}
          </ul>
        </section>
      )}
      </>
      )}
    </article>
  );
}
