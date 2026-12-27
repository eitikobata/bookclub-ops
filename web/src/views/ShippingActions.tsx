import { type FormEvent, useState } from 'react';
import { api, type BookRow, type ShipmentRow, type ShippingOptions } from '../api';
import { useConsole } from '../context';
import { href } from '../router';
import { useApi } from '../useApi';

/** Every action here runs for real; in the demo's guest mode the server undoes it right after. */
const GUEST_NOTE = 'Guest mode: this was checked against the real data and undone, so the next visitor finds the demo as it was. Sign in with a staff account to do it for real.';

type Msg = { ok: boolean; text: string };

function useShipping(customerId: string) {
  const { version } = useConsole();
  return useApi<ShippingOptions>(`/customers/${customerId}/shipping`, version);
}

/**
 * A new package, on its own page: books the customer is owed that can leave now, plus courtesy
 * copies. Leaving a book out is how a package is split: it stays owed and goes in the next box.
 */
export function NewPackage({ customerId }: { customerId: string }) {
  const { changed } = useConsole();
  const { data, error } = useShipping(customerId);
  const [picked, setPicked] = useState<string[]>([]);
  const [courtesy, setCourtesy] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>();

  if (error) return <p className="error section-body">{error}</p>;
  if (!data) return <p className="loading section-body">Loading what the customer is owed…</p>;
  if (!data.can) return <p className="empty section-body">Support and logistics create packages.</p>;

  const ready = data.owed.filter((o) => o.canSendNow);
  const waiting = data.owed.filter((o) => !o.canSendNow);
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const courtesyNeedsNote = courtesy !== '' && note.trim().length < 3;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api<{ applied: boolean; tracking: string; books: string[]; stillOwed: number }>(`/customers/${customerId}/shipments`, {
        method: 'POST',
        body: JSON.stringify({ entitlementIds: picked, courtesyTitleIds: courtesy ? [courtesy] : [], note }),
      });
      const what = res.books.join(', ');
      setMsg(
        res.applied
          ? { ok: true, text: `Package handed to the carrier, tracking ${res.tracking}: ${what}.${res.stillOwed ? ` ${res.stillOwed} more still owed; they go in the next box.` : ''}` }
          : { ok: true, text: `It would ship ${what}. ${GUEST_NOTE}` },
      );
      if (res.applied) {
        setPicked([]);
        setCourtesy('');
        setNote('');
        changed();
      }
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="section-body page-form" onSubmit={submit}>
      <p className="crumbs">
        <a href={href('customer', customerId, 'shipments')}>Shipments</a> / New package
      </p>
      <h2>New package</h2>
      <p className="sub">
        Sends now, to the customer's current address. Leave a book out and it stays owed: it goes in the next box, so one missing book never holds up the
        rest.
      </p>

      <fieldset>
        <legend>Books owed that can leave now</legend>
        {ready.length ? (
          <ul className="plain checks">
            {ready.map((o) => (
              <li key={o.id}>
                <label>
                  <input type="checkbox" checked={picked.includes(o.id)} onChange={() => toggle(o.id)} />
                  <span>
                    <strong>{o.title}</strong>
                    <span className="kind">{o.cycle ?? SOURCE_WORD[o.source]}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">Nothing in stock is waiting for this customer.</p>
        )}
        {waiting.length > 0 && (
          <>
            <p className="muted">Can't leave yet:</p>
            <ul className="plain checks">
              {waiting.map((o) => (
                <li key={o.id} className="muted">
                  <strong>{o.title ?? 'Title to be announced'}</strong> <span className="kind">{o.why}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </fieldset>

      <fieldset>
        <legend>Courtesy copy (optional)</legend>
        <label>
          Book
          <select value={courtesy} onChange={(e) => setCourtesy(e.target.value)}>
            <option value="">None</option>
            {data.titles.map((t) => (
              <option key={t.id} value={t.id} disabled={t.available < 1}>
                {t.name} ({t.available < 1 ? 'out of stock' : `${t.available} in stock`})
              </option>
            ))}
          </select>
        </label>
      </fieldset>

      <label>
        Note {courtesy ? '(say why the courtesy copy)' : '(optional)'}
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={300} placeholder="For example: first part of the patron pack; backlist 2 follows when it arrives" />
      </label>

      <div className="actions">
        <button type="submit" className="primary" disabled={busy || (!picked.length && !courtesy) || courtesyNeedsNote}>
          Send now
        </button>
        <a href={href('customer', customerId, 'shipments')}>Back to shipments</a>
      </div>
      {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
    </form>
  );
}

const SOURCE_WORD: Record<string, string> = { SUBSCRIPTION: 'Subscription', BONUS: 'Bonus', PURCHASE: 'Add-on bought' };

/** Send a package again, all of it or the books picked, with the reason on the record. */
export function ResendForm({ customerId, shipment }: { customerId: string; shipment: ShipmentRow }) {
  const { changed } = useConsole();
  const { data } = useShipping(customerId);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>(shipment.titles.map((t) => t.id));
  const [cause, setCause] = useState('CARRIER_DAMAGED');
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState<Msg>();

  if (!data?.can || shipment.status === 'LABEL_CREATED' || shipment.status === 'CANCELED' || shipment.replacedBy > 0) return null;
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}>
        Send again
      </button>
    );
  }
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const res = await api<{ applied: boolean; tracking: string; books: string[] }>(`/shipments/${shipment.id}/reship`, {
        method: 'POST',
        body: JSON.stringify({ entitlementIds: picked, causeCode: cause, note }),
      });
      setMsg(res.applied ? { ok: true, text: `Sent again, tracking ${res.tracking}: ${res.books.join(', ')}.` } : { ok: true, text: `It would send ${res.books.join(', ')} again. ${GUEST_NOTE}` });
      if (res.applied) changed();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  return (
    <form className="note-form" onSubmit={submit}>
      <fieldset>
        <legend>Which books go again</legend>
        <ul className="plain checks">
          {shipment.titles.map((t) => (
            <li key={t.id}>
              <label>
                <input type="checkbox" checked={picked.includes(t.id)} onChange={() => toggle(t.id)} /> {t.title}
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <label>
        Why
        <select value={cause} onChange={(e) => setCause(e.target.value)}>
          {data.causes.map((c) => (
            <option key={c.code} value={c.code}>
              {c.description}
            </option>
          ))}
        </select>
      </label>
      <label>
        Note (optional)
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="For example: cover torn, photo in the ticket" />
      </label>
      <div className="actions">
        <button type="submit" className="primary" disabled={!picked.length}>
          Send again
        </button>
        <button type="button" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
      {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
    </form>
  );
}

/** Swap the title of a book that has not left; a book already packed becomes an ask to logistics. */
export function SwapForm({ customerId, book, onClose }: { customerId: string; book: BookRow; onClose: () => void }) {
  const { changed } = useConsole();
  const { data } = useShipping(customerId);
  const [title, setTitle] = useState('');
  const [reason, setReason] = useState('');
  const [msg, setMsg] = useState<Msg>();
  if (!data) return <p className="loading">Loading titles…</p>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const res = await api<{ mode: 'SWAPPED' | 'ASKED'; applied: boolean; title?: string; servedWaiting?: boolean }>(`/books/${book.id}/swap`, {
        method: 'POST',
        body: JSON.stringify({ titleId: title, reason }),
      });
      if (res.mode === 'ASKED') setMsg({ ok: true, text: 'The box is already packed, so logistics got an ask to swap it before it leaves. It shows on the Problems tab.' });
      else if (!res.applied) setMsg({ ok: true, text: `It would become ${res.title}. ${GUEST_NOTE}` });
      else setMsg({ ok: true, text: `Now ${res.title}, with a copy set aside.${res.servedWaiting ? ' The copy it held went to the next member waiting for it.' : ''}` });
      if (res.applied) changed();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  return (
    <form className="note-form swap-form" onSubmit={submit}>
      <div className="ask-row">
        <label>
          Send instead
          <select value={title} onChange={(e) => setTitle(e.target.value)} required>
            <option value="">Pick a book</option>
            {data.titles
              .filter((t) => t.name !== book.title)
              .map((t) => (
                <option key={t.id} value={t.id} disabled={t.available < 1}>
                  {t.name} ({t.available < 1 ? 'out of stock' : `${t.available} in stock`})
                </option>
              ))}
          </select>
        </label>
        <label>
          Why
          <input value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} maxLength={300} required placeholder="For example: already owns this one" />
        </label>
      </div>
      <div className="actions">
        <button type="submit" className="primary" disabled={!title || reason.trim().length < 3}>
          Swap
        </button>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
    </form>
  );
}
