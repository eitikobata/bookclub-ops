import { useEffect, useMemo, useState } from 'react';
import { api, type Cause, type Me, type Persona, type Sector, session } from './api';
import { ChangePassword, Landing } from './Landing';
import { MARKET, SECTOR } from './labels';
import { useApi } from './useApi';
import { Overview } from './views/Overview';
import { SECTORS, SectorView } from './views/SectorView';
import { TicketQueue } from './views/TicketQueue';
import { ThemeToggle } from './theme';

type Tab = 'overview' | 'sector' | 'queue';

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (!session.get()) return setChecked(true);
    api<Me>('/auth/me')
      .then(setMe)
      .catch(() => session.clear())
      .finally(() => setChecked(true));
  }, []);

  if (!checked) return null;
  if (!me) return <Landing onEnter={setMe} />;
  if (me.mustChangePassword) return <ChangePassword onDone={() => setMe({ ...me, mustChangePassword: false })} />;
  return <Console me={me} onSwitch={setMe} onLeave={() => setMe(null)} />;
}

function Console({ me, onSwitch, onLeave }: { me: Me; onSwitch: (m: Me) => void; onLeave: () => void }) {
  const isManager = me.role !== 'STAFF';
  const tabs: { id: Tab; label: string }[] = isManager
    ? [
        { id: 'overview', label: 'Overview' },
        { id: 'sector', label: 'Sectors' },
        { id: 'queue', label: 'Support queue' },
      ]
    : [{ id: 'sector', label: `${SECTOR[me.sector!]}` }, ...(me.sector === 'SUPPORT' ? [{ id: 'queue' as Tab, label: 'Support queue' }] : [])];
  const [tab, setTab] = useState<Tab>(tabs[0].id);
  const [sector, setSector] = useState<Sector>('FINANCE');
  const causeList = useApi<Cause[]>('/causes');
  const causes = useMemo(() => new Map((causeList.data ?? []).map((c) => [c.code, c])), [causeList.data]);
  const personas = useApi<Persona[]>(me.isPersona ? '/auth/personas' : null);

  useEffect(() => setTab(tabs[0].id), [me.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const leave = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    session.clear();
    onLeave();
  };
  const switchTo = async (id: string) => {
    const r = await api<{ token: string; user: Me }>('/auth/persona', { method: 'POST', body: JSON.stringify({ id }) });
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    session.set(r.token);
    onSwitch(r.user);
  };

  const scope = isManager
    ? 'every sector, both markets'
    : `${SECTOR[me.sector!].toLowerCase()}, ${me.markets.length === 1 ? MARKET[me.markets[0]] : 'both markets'}`;

  return (
    <div className="console">
      <header className="bar">
        <p className="brand">Bookclub ops</p>
        <nav aria-label="Views">
          {tabs.map((t) => (
            <button key={t.id} type="button" aria-current={tab === t.id ? 'page' : undefined} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </nav>
        <div className="who">
          {me.isPersona && personas.data ? (
            <label>
              <span className="visually-hidden">Viewing as</span>
              <select value={me.id} onChange={(e) => switchTo(e.target.value)}>
                {personas.data.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span>{me.name}</span>
          )}
          <span className="scope">Seeing {scope}</span>
          <ThemeToggle />
          <button type="button" className="quiet" onClick={leave}>
            {me.isPersona ? 'Change point of view' : 'Sign out'}
          </button>
        </div>
      </header>

      <main>
        {tab === 'overview' && <Overview causes={causes} />}
        {tab === 'sector' &&
          (isManager ? (
            <>
              <div className="sector-pick" role="group" aria-label="Sector">
                {SECTORS.map((s) => (
                  <button key={s} type="button" aria-pressed={sector === s} onClick={() => setSector(s)}>
                    {SECTOR[s]}
                  </button>
                ))}
              </div>
              <SectorView key={sector} causes={causes} sector={sector} />
            </>
          ) : (
            <SectorView causes={causes} />
          ))}
        {tab === 'queue' && <TicketQueue causes={causes} />}
      </main>
    </div>
  );
}
