import { type FormEvent, useState } from 'react';
import { api, type CustomerHit } from '../api';
import { useConsole } from '../context';

/** Find a customer by e-mail or name, the way an agent does when someone writes in. */
export function Customers() {
  const { openCustomer } = useConsole();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<CustomerHit[] | null>(null);
  const [error, setError] = useState<string>();

  const search = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    try {
      setHits(await api<CustomerHit[]>(`/customers?q=${encodeURIComponent(q)}`));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <article className="view">
      <header className="lede">
        <h1>Find a customer.</h1>
        <p className="sub">Search by e-mail or name. The card shows subscriptions, packages, payments, conversations and open problems together.</p>
      </header>
      <form className="search" onSubmit={search} role="search">
        <label>
          <span className="visually-hidden">E-mail or name</span>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="e-mail or name, for example sim.27" minLength={2} required />
        </label>
        <button type="submit" className="primary">
          Search
        </button>
      </form>
      {error && <p className="error">{error}</p>}
      {hits &&
        (hits.length ? (
          <ul className="plain hits">
            {hits.map((h) => (
              <li key={h.id}>
                <button type="button" className="link" onClick={() => openCustomer(h.id)}>
                  {h.email}
                </button>
                <span className="kind">
                  {h.name}, {h.market}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">No customer matches that.</p>
        ))}
    </article>
  );
}
