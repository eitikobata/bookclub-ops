import type { Cause, IncidentView, Ticket } from '../api';
import { age, REASON, SECTOR } from '../labels';
import { useApi } from '../useApi';
import { useConsole } from '../context';

/** The promise to customers: a first answer within a day. */
const SLA_HOURS = 24;
const HOUR = 3600_000;

/** Hours left before the first-answer promise is broken (negative: already broken), or null once answered. */
function slaLeft(t: Ticket, now: string) {
  if (t.status !== 'OPEN' || t.firstResponseAt) return null;
  return (new Date(t.openedAt).getTime() + SLA_HOURS * HOUR - new Date(now).getTime()) / HOUR;
}

const CHANNEL: Record<string, string> = { EMAIL: 'E-mail', CHAT: 'Chat', WHATSAPP: 'WhatsApp', INSTAGRAM: 'Instagram', FACEBOOK: 'Facebook' };

/**
 * Open conversations, newest first, with what the system already knows about why the customer
 * wrote in: the agent starts the reply knowing whether it is a lost package or a declined card.
 */
export function TicketQueue({ causes }: { causes: Map<string, Cause> }) {
  const { version, openCustomer } = useConsole();
  const tickets = useApi<Ticket[]>('/tickets', version);
  // The business date (the demo runs on a simulated calendar) comes with any period-bound view.
  const today = useApi<IncidentView>('/incidents', version);
  if (tickets.error) return <p className="error">{tickets.error}</p>;
  if (!tickets.data || !today.data) return <p className="loading">Loading the queue…</p>;

  const waiting = tickets.data.filter((t) => t.status === 'OPEN');
  const withCustomer = tickets.data.filter((t) => t.status === 'PENDING');
  const now = today.data.period.to;

  const rows = (list: Ticket[]) =>
    list.map((t) => (
      <tr key={t.id}>
        <td>
          {age(t.openedAt, now)}
          {(() => {
            const left = slaLeft(t, now);
            if (left === null) return null;
            return left < 0 ? (
              <span className="kind error-text">{Math.ceil(-left)} h past the 24 h promise</span>
            ) : (
              <span className="kind">{Math.floor(left)} h left to answer</span>
            );
          })()}
        </td>
        <td>{t.market}</td>
        <td>{CHANNEL[t.channel] ?? t.channel}</td>
        <td>{REASON[t.reason] ?? t.reason}</td>
        <td>
          {t.customer ? (
            <button type="button" className="link" onClick={() => openCustomer(t.customer!.id)}>
              {t.customer.email}
            </button>
          ) : (
            <span className="muted">not a customer yet</span>
          )}
        </td>
        <td>
          {t.cause ? (
            <span className={`cause ${t.cause.originSector === 'EXTERNAL' ? 'cause-external' : 'cause-internal'}`}>
              {causes.get(t.cause.code)?.description ?? t.cause.code}
              <span className="from">, started in {SECTOR[t.cause.originSector].toLowerCase()}</span>
              {t.cause.classifiedBy === 'HUMAN' && <span className="from">, set by an agent</span>}
            </span>
          ) : (
            <span className="muted">No failure found</span>
          )}
        </td>
        <td>{t.reopenedCount ? `Reopened ${t.reopenedCount}×` : ''}</td>
      </tr>
    ));

  const table = (list: Ticket[], caption: string) => (
    <table className="data">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Waiting</th>
          <th scope="col">Market</th>
          <th scope="col">Channel</th>
          <th scope="col">About</th>
          <th scope="col">Customer</th>
          <th scope="col">Why it happened</th>
          <th scope="col">
            <span className="visually-hidden">Notes</span>
          </th>
        </tr>
      </thead>
      <tbody>{rows(list)}</tbody>
    </table>
  );

  return (
    <article className="view">
      <header className="lede">
        <h1>
          {waiting.length ? `${waiting.length} ${waiting.length === 1 ? 'conversation needs' : 'conversations need'} an answer.` : 'Nobody is waiting for an answer.'}
        </h1>
        <p className="sub">
          {(() => {
            const late = waiting.filter((t) => (slaLeft(t, now) ?? 0) < 0).length;
            return late ? `${late} already past the 24-hour promise. ` : '';
          })()}
          {withCustomer.length} more {withCustomer.length === 1 ? 'is' : 'are'} waiting on the customer.
        </p>
      </header>
      {waiting.length > 0 && table(waiting, 'Waiting on us')}
      {withCustomer.length > 0 && table(withCustomer, 'Waiting on the customer')}
    </article>
  );
}
