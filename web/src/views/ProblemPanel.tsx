import { type FormEvent, useState } from 'react';
import { api, type ProblemAction, type ProblemDetail } from '../api';
import { useConsole } from '../context';
import { ACTION, amount, COMMON_STEPS, KIND, SECTOR, STATUS, when } from '../labels';
import { useApi } from '../useApi';
import { AddressForm } from './AddressForm';
import { AskForm } from './Handoffs';

const VERB: Record<Exclude<ProblemAction, 'NOTE'>, string> = { START: 'Start working on it', RESOLVE: 'Resolve', REOPEN: 'Reopen' };
const NOTE_LABEL: Record<ProblemAction, string> = {
  START: '',
  RESOLVE: 'What was done',
  REOPEN: 'Why it is not solved',
  NOTE: 'Note for the owner',
};

/** One problem: where it started, who owns it, what has been done, and the next step. */
export function ProblemPanel({ id }: { id: string }) {
  const { version, changed, openCustomer, me } = useConsole();
  const { data, error } = useApi<ProblemDetail>(`/incidents/${id}`, version);
  const [writing, setWriting] = useState<ProblemAction | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading…</p>;

  const send = async (kind: ProblemAction, text?: string) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await api(`/incidents/${id}/actions`, { method: 'POST', body: JSON.stringify({ kind, note: text }) });
      setWriting(null);
      setNote('');
      changed();
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (writing) send(writing, note);
  };

  const third = data.originSector === 'EXTERNAL';
  const addressFix = data.cause === 'ADDRESS_INVALID' && data.customer && data.status !== 'RESOLVED' && data.can.act;

  return (
    <article className="record">
      <header>
        <p className="period">
          {KIND[data.kind] ?? data.kind}, {data.market}, {when(data.at)}
        </p>
        <h2>{data.causeDescription}</h2>
        <p className="sub">
          {third ? `Caused outside the company, landed on ${SECTOR[data.surfacedIn].toLowerCase()}.` : `Started in ${SECTOR[data.originSector].toLowerCase()}, landed on ${SECTOR[data.surfacedIn].toLowerCase()}.`}{' '}
          {SECTOR[data.ownerSector]} owns it. Cost so far {amount(data.costCents, data.currency)}.
        </p>
        <p>
          <span className={`status status-${data.status.toLowerCase()}`}>{STATUS[data.status]}</span>
          {data.changedByYou && <span className="kind">changed by you in this demo</span>}
        </p>
      </header>

      {data.customer && (
        <p>
          Customer:{' '}
          <button type="button" className="link" onClick={() => openCustomer(data.customer!.id)}>
            {data.customer.name} ({data.customer.email})
          </button>
        </p>
      )}

      {addressFix && (
        <section aria-labelledby="fix-title" className="fix">
          <h3 id="fix-title">Fix the address</h3>
          <p className="sub">A complete address removes the cause: held shipments go out and this problem closes.</p>
          <AddressForm customerId={data.customer!.id} market={data.market} onSaved={changed} />
        </section>
      )}

      {(data.can.actions.length > 0 || data.can.note) && !writing && (
        <div className="actions">
          {data.can.actions.map((a) => (
            <button key={a} type="button" className={a === 'RESOLVE' ? 'primary' : undefined} disabled={busy} onClick={() => (a === 'START' ? send(a) : setWriting(a))}>
              {VERB[a]}
            </button>
          ))}
          {data.can.note && (
            <button type="button" disabled={busy} onClick={() => setWriting('NOTE')}>
              Add a note
            </button>
          )}
        </div>
      )}
      {!data.can.act && !data.can.note && <p className="muted">Only {SECTOR[data.ownerSector].toLowerCase()} can act on this.</p>}
      {!data.can.act && data.can.note && me.role === 'STAFF' && (
        <p className="muted">{SECTOR[data.ownerSector]} owns this; you can leave them a note.</p>
      )}

      {writing && (
        <form className="note-form" onSubmit={submit}>
          {writing !== 'REOPEN' && (COMMON_STEPS[data.cause] ?? []).length > 0 && (
            <div className="steps" role="group" aria-label="Common steps">
              {COMMON_STEPS[data.cause].map((step) => (
                <button key={step} type="button" className="chip" aria-pressed={note === step} onClick={() => setNote(step)}>
                  {step}
                </button>
              ))}
            </div>
          )}
          <label>
            {NOTE_LABEL[writing]}
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={1000} required minLength={3} autoFocus />
          </label>
          <div className="actions">
            <button type="submit" className="primary" disabled={busy || note.trim().length < 3}>
              {writing === 'NOTE' ? 'Add note' : VERB[writing]}
            </button>
            <button type="button" onClick={() => setWriting(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {problem && <p className="error">{problem}</p>}

      {data.status !== 'RESOLVED' && (data.can.act || data.can.note) && <AskForm incidentId={data.id} />}

      <section aria-labelledby="timeline-title">
        <h3 id="timeline-title">What happened since</h3>
        {data.timeline.length === 0 ? (
          <p className="empty">Nobody has worked on it yet.</p>
        ) : (
          <ol className="timeline">
            {data.timeline.map((t) => (
              <li key={t.id} className={t.kind === 'RESOLVE' ? 'tl-resolve' : undefined}>
                <span className="tl-when">{when(t.at)}</span>
                <span className="tl-what">
                  <strong>{ACTION[t.kind]}</strong> by {t.actor}
                  {t.yours && <span className="kind">you, in this demo</span>}
                  {t.note && <span className="tl-note">{t.note}</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </article>
  );
}
