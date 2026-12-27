import { type FormEvent, useEffect, useRef, useState } from 'react';
import { api, type CustomerHit } from '../api';
import { href } from '../router';

const RECENT = 'bookclub-ops.recent';

/** Customers this browser opened lately: an agent comes back to the same few people all day. */
export function rememberCustomer(c: { id: string; name: string; email: string; market: string }) {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT) ?? '[]') as CustomerHit[];
    const next = [{ ...c, clubs: [] }, ...list.filter((x) => x.id !== c.id)].slice(0, 8);
    localStorage.setItem(RECENT, JSON.stringify(next));
  } catch {
    // storage blocked: no recent list
  }
}

function recent(): CustomerHit[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT) ?? '[]') as CustomerHit[];
  } catch {
    return [];
  }
}

/**
 * The home screen: find the customer. Anything an agent has at hand works: e-mail, name,
 * a tracking code, or an id from Stripe or the helpdesk.
 */
export function Customers() {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<CustomerHit[] | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const search = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setBusy(true);
    try {
      setHits(await api<CustomerHit[]>(`/customers?q=${encodeURIComponent(q.trim())}`));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const last = recent();

  return (
    <article className="view search-home">
      <header className="lede">
        <h1>Find a customer</h1>
      </header>
      <form className="search big" onSubmit={search} role="search">
        <label>
          <span className="visually-hidden">Search customers</span>
          <input ref={input} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="E-mail, name, tracking code or Stripe id" minLength={2} required />
        </label>
        <button type="submit" className="primary" disabled={busy}>
          Search
        </button>
      </form>
      {error && <p className="error">{error}</p>}

      {hits &&
        (hits.length ? (
          <section aria-label="Results">
            <p className="sub">
              {hits.length} {hits.length === 1 ? 'customer' : 'customers'}
              {hits.length === 20 ? ' (first 20; type more to narrow)' : ''}
            </p>
            <ul className="hits">
              {hits.map((h) => (
                <li key={h.id}>
                  <a href={href('customer', h.id)}>
                    <strong>{h.name}</strong>
                    <span>{h.email}</span>
                    <span className="kind">
                      {h.market === 'US' ? 'United States' : 'Brazil'}
                      {h.clubs.length ? `, ${h.clubs.join('; ')}` : ', no active subscription'}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <p className="empty">Nobody matches “{q}”. Try part of the e-mail, or the tracking code from the package.</p>
        ))}

      {!hits && last.length > 0 && (
        <section aria-labelledby="recent-title">
          <h2 id="recent-title">Opened recently</h2>
          <ul className="hits">
            {last.map((h) => (
              <li key={h.id}>
                <a href={href('customer', h.id)}>
                  <strong>{h.name}</strong>
                  <span>{h.email}</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}
