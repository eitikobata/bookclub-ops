import { type FormEvent, useState } from 'react';
import { api, type AddressView, type Market } from '../api';

type Fields = { line1: string; line2: string; city: string; region: string; postalCode: string };
const empty: Fields = { line1: '', line2: '', city: '', region: '', postalCode: '' };

/**
 * Registration's correction. The API checks what a carrier needs and says what is missing;
 * the form only marks the obvious required fields.
 */
export function AddressForm({ customerId, market, current, onSaved }: { customerId: string; market: Market; current?: AddressView | null; onSaved: () => void }) {
  const [f, setF] = useState<Fields>(
    current ? { line1: current.line1, line2: current.line2 ?? '', city: current.city, region: current.region, postalCode: current.postalCode } : empty,
  );
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const set = (k: keyof Fields) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(undefined);
    try {
      const r = await api<{ saved: boolean; sandbox: boolean; resolved: number }>(`/customers/${customerId}/address`, { method: 'POST', body: JSON.stringify(f) });
      const released = r.resolved ? ` ${r.resolved} ${r.resolved === 1 ? 'problem' : 'problems'} caused by the old address closed.` : '';
      setMsg({ ok: true, text: r.sandbox ? `Done in your demo copy.${released}` : `Address saved.${released}` });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const us = market === 'US';
  return (
    <form className="address-form" onSubmit={submit}>
      <label className="wide">
        Street and number
        <input value={f.line1} onChange={set('line1')} required autoComplete="off" />
      </label>
      <label className="wide">
        Apartment, suite <span className="muted">(optional)</span>
        <input value={f.line2} onChange={set('line2')} autoComplete="off" />
      </label>
      <label>
        City
        <input value={f.city} onChange={set('city')} required autoComplete="off" />
      </label>
      <label>
        {us ? 'State' : 'State (UF)'}
        <input value={f.region} onChange={set('region')} required={us} autoComplete="off" />
      </label>
      <label>
        {us ? 'ZIP code' : 'CEP'}
        <input value={f.postalCode} onChange={set('postalCode')} required autoComplete="off" />
      </label>
      <div className="actions wide">
        <button type="submit" className="primary" disabled={busy}>
          Save address
        </button>
      </div>
      {msg && <p className={`wide ${msg.ok ? 'ok' : 'error'}`}>{msg.text}</p>}
    </form>
  );
}
