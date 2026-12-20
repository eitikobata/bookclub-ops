import { type FormEvent, useState } from 'react';
import { api, type Handoff, type HandoffList, type Sector } from '../api';
import { useConsole } from '../context';
import { age, SECTOR, when } from '../labels';
import { useApi } from '../useApi';

const TEAMS: Sector[] = ['SUPPORT', 'LOGISTICS', 'FINANCE', 'COMMERCIAL', 'REGISTRATION'];
const DUE = [
  { hours: 4, label: 'within 4 hours' },
  { hours: 24, label: 'within a day' },
  { hours: 72, label: 'within 3 days' },
];

/** Ask another team for something concrete, with a deadline. Tied to a customer or a problem. */
export function AskForm({ customerId, incidentId }: { customerId?: string; incidentId?: string }) {
  const { me, changed } = useConsole();
  const teams = TEAMS.filter((t) => t !== me.sector);
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState<Sector>(teams[0]);
  const [ask, setAsk] = useState('');
  const [due, setDue] = useState(24);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}>
        Ask another team
      </button>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/handoffs', { method: 'POST', body: JSON.stringify({ toSector: to, ask, dueHours: due, customerId, incidentId }) });
      setMsg({ ok: true, text: `Sent to ${SECTOR[to].toLowerCase()}. It shows up in their work list with the deadline.` });
      setAsk('');
      changed();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  return (
    <form className="note-form" onSubmit={submit}>
      <div className="ask-row">
        <label>
          Team
          <select value={to} onChange={(e) => setTo(e.target.value as Sector)}>
            {teams.map((t) => (
              <option key={t} value={t}>
                {SECTOR[t]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Answer needed
          <select value={due} onChange={(e) => setDue(Number(e.target.value))}>
            {DUE.map((d) => (
              <option key={d.hours} value={d.hours}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        What you need from them
        <textarea value={ask} onChange={(e) => setAsk(e.target.value)} rows={3} minLength={5} maxLength={1000} required placeholder="For example: confirm the replacement left the warehouse and send the tracking number" />
      </label>
      <div className="actions">
        <button type="submit" className="primary" disabled={ask.trim().length < 5}>
          Send the ask
        </button>
        <button type="button" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
      {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
    </form>
  );
}

/** Asks for a team (inbox) or made by it (sent). */
export function AskList({ box, customerId, title }: { box: 'inbox' | 'sent'; customerId?: string; title: string }) {
  const { version } = useConsole();
  const q = new URLSearchParams({ box, ...(customerId ? { customerId, status: 'ALL' } : {}) });
  const { data, error } = useApi<HandoffList>(`/handoffs?${q}`, version);
  if (error) return <p className="error">{error}</p>;
  if (!data || data.items.length === 0) return null;
  const late = data.items.filter((h) => h.late).length;
  return (
    <section aria-label={title}>
      <h2>
        {title}
        {late > 0 && <span className="error-text">, {late} late</span>}
      </h2>
      <ul className="plain asks">
        {data.items.map((h) => (
          <AskItem key={h.id} h={h} now={data.now} canAnswer={box === 'inbox'} />
        ))}
      </ul>
    </section>
  );
}

function AskItem({ h, now, canAnswer }: { h: Handoff; now: string; canAnswer: boolean }) {
  const { changed, openCustomer, openProblem } = useConsole();
  const [answer, setAnswer] = useState('');
  const [err, setErr] = useState<string>();
  const send = async (status: 'DONE' | 'DECLINED') => {
    try {
      await api(`/handoffs/${h.id}/answer`, { method: 'POST', body: JSON.stringify({ status, answer }) });
      changed();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const from = h.fromSector ? SECTOR[h.fromSector] : 'Management';
  return (
    <li>
      <p>
        <strong>{h.ask}</strong>
      </p>
      <p className="kind">
        {from} to {SECTOR[h.toSector].toLowerCase()}, asked by {h.askedBy} {age(h.at, now)} ago.{' '}
        {h.status === 'OPEN' ? (
          h.late ? (
            <span className="error-text">Late: was due {when(h.dueAt)}.</span>
          ) : (
            <>Due {when(h.dueAt)}.</>
          )
        ) : (
          <>
            {h.status === 'DONE' ? 'Done' : 'Declined'} by {h.answeredBy}: {h.answer}
          </>
        )}
        {h.yours && ' (your demo)'}
      </p>
      {(h.customer || h.incident) && (
        <p className="kind">
          {h.customer && (
            <button type="button" className="link" onClick={() => openCustomer(h.customer!.id)}>
              {h.customer.email}
            </button>
          )}
          {h.incident && (
            <>
              {h.customer ? ', ' : ''}
              <button type="button" className="link" onClick={() => openProblem(h.incident!.id)}>
                {h.incident.cause}
              </button>
            </>
          )}
        </p>
      )}
      {canAnswer && h.status === 'OPEN' && (
        <div className="answer">
          <input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" aria-label="Your answer" />
          <button type="button" className="primary" disabled={answer.trim().length < 3} onClick={() => send('DONE')}>
            Done
          </button>
          <button type="button" disabled={answer.trim().length < 3} onClick={() => send('DECLINED')}>
            Cannot do it
          </button>
        </div>
      )}
      {err && <p className="error">{err}</p>}
    </li>
  );
}
