import { Fragment, useEffect, useState } from 'react';
import type { BookRow, CustomerCard, PaymentRow, ShipmentRow } from '../api';
import { useConsole } from '../context';
import { amount, day, KIND, PER, REASON, SECTOR, STATUS, when } from '../labels';
import { href } from '../router';
import { useApi } from '../useApi';
import { AddressForm } from './AddressForm';
import { rememberCustomer } from './Customers';
import { AskForm, AskList } from './Handoffs';
import { MemberPreview } from './MemberPreview';
import { NewPackage, ResendForm, SwapForm } from './ShippingActions';
import { ConversationReplies } from './Replies';

const SECTIONS = [
  { id: 'overview', label: 'Details' },
  { id: 'payments', label: 'Payments' },
  { id: 'books', label: 'Books' },
  { id: 'shipments', label: 'Shipments' },
  { id: 'conversations', label: 'Conversations' },
  { id: 'problems', label: 'Problems' },
  { id: 'member', label: 'As the member sees it' },
] as const;
type Section = (typeof SECTIONS)[number]['id'];

const SUB_STATUS: Record<string, string> = { ACTIVE: 'Active', PAST_DUE: 'Payment overdue', CANCELED: 'Canceled' };
const PAY_STATUS: Record<string, string> = { SUCCEEDED: 'Paid', FAILED: 'Declined', PENDING: 'Pending' };
const PAY_KIND: Record<string, string> = { CHARGE: 'Charge', REFUND: 'Refund' };
const BOOK_STATUS: Record<string, string> = {
  PENDING: 'Waiting for its cycle',
  RESERVED: 'Copy set aside',
  BACKORDER: 'Waiting for stock',
  SHIPPED: 'Shipped',
  DELIVERED: 'Delivered',
  CANCELED: 'Canceled',
};
const SOURCE: Record<string, string> = { SUBSCRIPTION: 'Subscription', BONUS: 'Bonus', PURCHASE: 'One-off purchase' };
const ORIGIN: Record<string, string> = { REPLACEMENT: 'Replacement package', MANUAL: 'Sent by hand' };
const PACKAGE: Record<string, string> = {
  LABEL_CREATED: 'Label created',
  IN_TRANSIT: 'On the way',
  DELIVERED: 'Delivered',
  RETURNED: 'Returned to us',
  LOST: 'Lost by the carrier',
  CANCELED: 'Canceled',
};
const TICKET: Record<string, string> = { OPEN: 'Waiting on us', PENDING: 'Waiting on the customer', RESOLVED: 'Resolved' };
const CHANNEL: Record<string, string> = { EMAIL: 'E-mail', CHAT: 'Chat', INSTAGRAM: 'Instagram', FACEBOOK: 'Facebook' };

/**
 * One customer, one page, one tab per kind of record. The header stays the same on every tab,
 * so the agent always knows who they are looking at.
 */
export function CustomerPage({ id, section, sub }: { id: string; section?: string; sub?: string }) {
  const { version } = useConsole();
  const { data, error } = useApi<CustomerCard>(`/customers/${id}`, version);
  const current = (SECTIONS.find((s) => s.id === section)?.id ?? 'overview') as Section;

  useEffect(() => {
    if (data) rememberCustomer({ id: data.id, name: data.name, email: data.email, market: data.market });
  }, [data]);

  if (error) return <p className="error view">{error}</p>;
  if (!data) return <p className="loading view">Loading the customer…</p>;

  const open = data.problems.filter((p) => p.status !== 'RESOLVED').length;
  const active = data.subscriptions.filter((s) => s.status !== 'CANCELED');

  return (
    <article className="view customer">
      <p className="crumbs">
        <a href={href('search')}>Search</a> / {data.name}
      </p>
      <header className="customer-head">
        <div>
          <h1>{data.name}</h1>
          <p className="sub">
            {data.email}, {data.market === 'US' ? 'United States' : 'Brazil'}
            {data.since ? `, member since ${day(data.since)}` : ''}
          </p>
        </div>
        <ul className="facts" aria-label="At a glance">
          {active.length ? (
            active.map((s) => (
              <li key={s.id}>
                <strong>{s.club}</strong> {s.plan}
                {s.status === 'PAST_DUE' && <span className="error-text"> (payment overdue)</span>}
              </li>
            ))
          ) : (
            <li>No active subscription</li>
          )}
          {open > 0 && (
            <li>
              <a href={href('customer', id, 'problems')} className="error-text">
                {open} open {open === 1 ? 'problem' : 'problems'}
              </a>
            </li>
          )}
        </ul>
      </header>

      <nav className="section-tabs" aria-label="Customer record">
        {SECTIONS.map((s) => (
          <a key={s.id} href={href('customer', id, s.id)} aria-current={current === s.id ? 'page' : undefined}>
            {s.label}
          </a>
        ))}
      </nav>

      {current === 'overview' && <Overview card={data} />}
      {current === 'payments' && <Payments id={id} />}
      {current === 'books' && <Books id={id} />}
      {current === 'shipments' && (sub === 'new' ? <NewPackage customerId={id} /> : <Shipments id={id} />)}
      {current === 'conversations' && <Conversations card={data} />}
      {current === 'problems' && <Problems card={data} />}
      {current === 'member' && <MemberPreview card={data} />}
    </article>
  );
}

function Overview({ card }: { card: CustomerCard }) {
  const { changed } = useConsole();
  const [editing, setEditing] = useState(false);
  const addr = card.address.latest;
  return (
    <div className="section-body">
      <section aria-labelledby="c-reg">
        <h2 id="c-reg">Registration</h2>
        <dl className="fields">
          <dt>Name</dt>
          <dd>{card.name}</dd>
          <dt>E-mail</dt>
          <dd>{card.email}</dd>
          <dt>Market</dt>
          <dd>{card.market === 'US' ? 'United States (USD)' : 'Brazil (BRL)'}</dd>
          <dt>Address</dt>
          <dd>
            {addr ? (
              <>
                {addr.line1}
                {addr.line2 ? `, ${addr.line2}` : ''}
                <br />
                {addr.city} {addr.region} {addr.postalCode}, {addr.country}
                <br />
                {addr.valid ? <span className="muted">A carrier can ship here.</span> : <span className="error-text">Incomplete: shipments are on hold.</span>}
              </>
            ) : (
              <span className="error-text">No address on file: shipments are on hold.</span>
            )}
          </dd>
        </dl>
        {card.can.editAddress &&
          (editing ? (
            <AddressForm customerId={card.id} market={card.market} current={addr} onSaved={changed} />
          ) : (
            <button type="button" onClick={() => setEditing(true)}>
              {addr ? 'Correct the address' : 'Add an address'}
            </button>
          ))}
      </section>

      <section aria-labelledby="c-subs">
        <h2 id="c-subs">Subscriptions</h2>
        {card.subscriptions.length ? (
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Club</th>
                <th scope="col">Plan</th>
                <th scope="col">Price</th>
                <th scope="col">Status</th>
                <th scope="col">Since</th>
                <th scope="col">Paid through</th>
              </tr>
            </thead>
            <tbody>
              {card.subscriptions.map((s) => (
                <tr key={s.id}>
                  <th scope="row">{s.club}</th>
                  <td>
                    {s.plan}
                    {s.tier === 'PATRON' && <span className="kind">includes the pack of released books and every add-on</span>}
                  </td>
                  <td>
                    {amount(s.priceCents, card.currency)} {PER[s.interval]}
                  </td>
                  <td className={s.status === 'PAST_DUE' ? 'error-text' : undefined}>
                    {SUB_STATUS[s.status] ?? s.status}
                    {s.canceledAt && <span className="kind">on {day(s.canceledAt)}</span>}
                  </td>
                  <td>{day(s.startedAt)}</td>
                  <td>{s.paidThrough ? day(s.paidThrough) : 'not paid yet'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="empty">No subscriptions.</p>
        )}
      </section>

      <section aria-labelledby="c-ask">
        <h2 id="c-ask">Need something from another team?</h2>
        <AskForm customerId={card.id} />
      </section>
    </div>
  );
}

function Payments({ id }: { id: string }) {
  const { version } = useConsole();
  const { data, error } = useApi<{ currency: string; items: PaymentRow[] }>(`/customers/${id}/payments`, version);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading payments…</p>;
  const paid = data.items.filter((p) => p.kind === 'CHARGE' && p.status === 'SUCCEEDED').reduce((n, p) => n + p.amountCents, 0);
  const declined = data.items.filter((p) => p.status === 'FAILED').length;
  return (
    <div className="section-body">
      <p className="sub">
        {amount(paid, data.currency)} paid in {data.items.filter((p) => p.status === 'SUCCEEDED').length === 1 ? 'one charge' : `${data.items.filter((p) => p.status === 'SUCCEEDED').length} charges`}
        {declined ? `, ${declined} declined` : ''}.
      </p>
      {data.items.length ? (
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">What</th>
              <th scope="col">Amount</th>
              <th scope="col">Result</th>
              <th scope="col">Reference</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((p) => (
              <tr key={p.id}>
                <td>{when(p.at)}</td>
                <td>{p.what || PAY_KIND[p.kind]}</td>
                <td>{amount(p.amountCents, p.currency)}</td>
                <td className={p.status === 'FAILED' ? 'error-text' : undefined}>{PAY_STATUS[p.status]}</td>
                <td className="muted">
                  {p.provider === 'STRIPE' ? 'Stripe' : p.provider === 'GURU' ? 'Guru' : p.provider} {p.reference}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="empty">No payments yet.</p>
      )}
    </div>
  );
}

function Books({ id }: { id: string }) {
  const { version } = useConsole();
  const { data, error } = useApi<BookRow[]>(`/customers/${id}/books`, version);
  const [filter, setFilter] = useState<'ALL' | 'SUBSCRIPTION' | 'OTHER'>('ALL');
  const [swapping, setSwapping] = useState<string | null>(null);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading books…</p>;
  const rows = data.filter((b) => filter === 'ALL' || (filter === 'SUBSCRIPTION' ? b.source === 'SUBSCRIPTION' : b.source !== 'SUBSCRIPTION'));
  const count = (pred: (b: BookRow) => boolean) => data.filter(pred).length;
  return (
    <div className="section-body">
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Show">
          <button type="button" aria-pressed={filter === 'ALL'} onClick={() => setFilter('ALL')}>
            All ({data.length})
          </button>
          <button type="button" aria-pressed={filter === 'SUBSCRIPTION'} onClick={() => setFilter('SUBSCRIPTION')}>
            Subscription ({count((b) => b.source === 'SUBSCRIPTION')})
          </button>
          <button type="button" aria-pressed={filter === 'OTHER'} onClick={() => setFilter('OTHER')}>
            One-off and bonus ({count((b) => b.source !== 'SUBSCRIPTION')})
          </button>
        </div>
      </div>
      {rows.length ? (
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Book</th>
              <th scope="col">Why they get it</th>
              <th scope="col">Status</th>
              <th scope="col">Shipped</th>
              <th scope="col">Delivered</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <Fragment key={b.id}>
              <tr>
                <th scope="row">
                  {b.title ?? <span className="muted">Title to be announced</span>}
                  {b.swaps.map((sw, k) => (
                    <span key={k} className="kind">
                      was {sw.from ?? 'to be announced'}; swapped by {sw.by}: {sw.reason}
                    </span>
                  ))}
                </th>
                <td>
                  <span className={`source source-${b.source.toLowerCase()}`}>{SOURCE[b.source]}</span>
                  <span className="kind">
                    {b.why}
                    {b.cycle ? ` (${day(b.cycle.startsAt)})` : ''}
                  </span>
                </td>
                <td className={b.status === 'BACKORDER' ? 'error-text' : undefined}>{BOOK_STATUS[b.status] ?? b.status}</td>
                <td>
                  {b.shippedAt ? day(b.shippedAt) : '—'}
                  {b.packages > 1 && <span className="kind">sent {b.packages} times</span>}
                </td>
                <td>{b.deliveredAt ? day(b.deliveredAt) : '—'}</td>
                <td>
                  {b.open && swapping !== b.id && (
                    <button type="button" className="small" onClick={() => setSwapping(b.id)}>
                      Swap
                    </button>
                  )}
                </td>
              </tr>
              {swapping === b.id && (
                <tr className="row-form">
                  <td colSpan={6}>
                    <SwapForm customerId={id} book={b} onClose={() => setSwapping(null)} />
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="empty">Nothing here.</p>
      )}
    </div>
  );
}

function Shipments({ id }: { id: string }) {
  const { version } = useConsole();
  const { data, error } = useApi<ShipmentRow[]>(`/customers/${id}/shipments`, version);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading shipments…</p>;
  return (
    <div className="section-body">
      <div className="toolbar spread">
        <p className="sub">Open a package to see every step, from the batch it left in to the customer's door.</p>
        <a className="button primary" href={href('customer', id, 'shipments', 'new')}>
          New package
        </a>
      </div>
      {!data.length && <p className="empty">Nothing shipped yet.</p>}
      <ul className="packages">
        {data.map((s, i) => (
          <li key={s.id}>
            <details open={i === 0}>
              <summary>
                <span className="pkg-when">{day(s.createdAt)}</span>
                <span className="pkg-what">
                  <strong>{s.titles.map((t) => t.title).join(', ') || 'Package'}</strong>
                  <span className="kind">
                    {ORIGIN[s.kind] ?? s.cycle}
                    {s.tracking ? `, tracking ${s.tracking}` : ''}
                  </span>
                </span>
                <span className={`pkg-status ${['LOST', 'RETURNED'].includes(s.status) ? 'error-text' : ''}`}>{PACKAGE[s.status] ?? s.status}</span>
              </summary>
              <div className="pkg-body">
                <p className="muted">
                  To {s.address || 'an address not recorded'}
                  {s.carrier ? `, with ${s.carrier}` : ''}.{' '}
                  {s.titles.map((t) => `${t.title} (${SOURCE[t.source].toLowerCase()})`).join(', ')}
                </p>
                <ol className="timeline">
                  {s.steps.map((st, j) => (
                    <li key={j} className={st.what === 'Delivered' ? 'tl-resolve' : ['Lost by the carrier', 'Returned to us'].includes(st.what) ? 'tl-bad' : undefined}>
                      <span className="tl-when">{when(st.at)}</span>
                      <span className="tl-what">
                        <strong>{st.what}</strong>
                        {st.detail && <span className="tl-note">{st.detail}</span>}
                      </span>
                    </li>
                  ))}
                </ol>
                <ResendForm customerId={id} shipment={s} />
              </div>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Conversations({ card }: { card: CustomerCard }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!card.tickets.length) return <p className="empty section-body">The customer has not written in.</p>;
  return (
    <div className="section-body">
      <p className="sub">What each conversation was about, what caused it, and the team's replies. Answer from here: it goes to the helpdesk the customer wrote to.</p>
      <table className="data">
        <thead>
          <tr>
            <th scope="col">Opened</th>
            <th scope="col">About</th>
            <th scope="col">Channel</th>
            <th scope="col">Status</th>
            <th scope="col">Why it happened</th>
            <th scope="col">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {card.tickets.map((t) => (
            <Fragment key={t.id}>
            <tr>
              <td>{when(t.openedAt)}</td>
              <td>
                {REASON[t.reason] ?? t.reason}
                {t.subject && <span className="kind">{t.subject}</span>}
              </td>
              <td>{CHANNEL[t.channel] ?? t.channel}</td>
              <td>{TICKET[t.status] ?? t.status}</td>
              <td>{t.cause ? `Started in ${SECTOR[t.cause.originSector].toLowerCase()}` : <span className="muted">No failure found</span>}</td>
              <td>
                <button type="button" className="small" aria-expanded={open === t.id} onClick={() => setOpen(open === t.id ? null : t.id)}>
                  {open === t.id ? 'Close' : 'Reply'}
                </button>
              </td>
            </tr>
            {open === t.id && (
              <tr className="row-form">
                <td colSpan={6}>
                  <ConversationReplies ticketId={t.id} />
                </td>
              </tr>
            )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Problems({ card }: { card: CustomerCard }) {
  return (
    <div className="section-body">
      <AskList box="inbox" customerId={card.id} title="Asks about this customer" />
      {card.problems.length ? (
        <table className="data">
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Problem</th>
              <th scope="col">Owner</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {card.problems.map((p) => (
              <tr key={p.id}>
                <td>{day(p.at)}</td>
                <td>
                  <a href={href('problem', p.id)}>{p.causeDescription}</a>
                  <span className="kind">{KIND[p.kind] ?? p.kind}</span>
                </td>
                <td>{SECTOR[p.ownerSector]}</td>
                <td>
                  <span className={`status status-${p.status.toLowerCase()}`}>{STATUS[p.status]}</span>
                  {p.changedByYou && <span className="kind">changed by you</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="empty">No problems recorded for this customer.</p>
      )}
    </div>
  );
}
