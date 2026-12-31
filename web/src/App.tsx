import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type Cause, type Me, type Persona, sandbox, type Sector, session } from './api';
import { ConsoleContext } from './context';
import { ChangePassword, Landing } from './Landing';
import { MARKET, SECTOR } from './labels';
import { useApi } from './useApi';
import { Overview } from './views/Overview';
import { SECTORS, SectorView } from './views/SectorView';
import { TicketQueue } from './views/TicketQueue';
import { AnswerQueue } from './views/AnswerQueue';
import { WorkQueue } from './views/WorkQueue';
import { ProblemPanel } from './views/ProblemPanel';
import { CustomerPage } from './views/CustomerPage';
import { go, href, useRoute } from './router';
import { Customers } from './views/Customers';
import { Team } from './views/Team';
import { LogisticsBoard } from './views/LogisticsBoard';
import { FinanceBoard } from './views/FinanceBoard';
import { CommercialBoard } from './views/CommercialBoard';
import { ThemeToggle } from './theme';

type Tab = 'answer' | 'search' | 'overview' | 'work' | 'sector' | 'queue' | 'logistics' | 'finance' | 'commercial' | 'team';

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
  // Staff open on their work list: what to do comes before how the month went.
  // Everyone starts on search: most work begins with "who is this customer?".
  const tabs: { id: Tab; label: string }[] = isManager
    ? [
        { id: 'search', label: 'Search' },
        { id: 'overview', label: 'Overview' },
        { id: 'work', label: 'Problems to fix' },
        { id: 'sector', label: 'Sectors' },
        { id: 'queue', label: 'Support queue' },
        { id: 'answer', label: 'Answer next' },
        { id: 'logistics', label: 'Stock' },
        { id: 'finance', label: 'Money at risk' },
        { id: 'commercial', label: 'Catalog' },
        ...(me.role === 'ADMIN' ? [{ id: 'team' as Tab, label: 'Team' }] : []),
      ]
    : [
        { id: 'search', label: 'Search' },
        { id: 'work', label: 'To fix' },
        ...(me.sector === 'SUPPORT'
          ? [
              { id: 'answer' as Tab, label: 'Answer next' },
              { id: 'queue' as Tab, label: 'Support queue' },
            ]
          : []),
        ...(me.sector === 'LOGISTICS' ? [{ id: 'logistics' as Tab, label: 'Stock and packages' }] : []),
        ...(me.sector === 'FINANCE' ? [{ id: 'finance' as Tab, label: 'Money at risk' }] : []),
        ...(me.sector === 'COMMERCIAL' ? [{ id: 'commercial' as Tab, label: 'Catalog and members' }] : []),
        { id: 'sector', label: `${SECTOR[me.sector!]} numbers` },
      ];
  const route = useRoute();
  const [page, ...rest] = route;
  const tab = (tabs.some((t) => t.id === page) ? page : 'search') as Tab;
  const [sector, setSector] = useState<Sector>('FINANCE');
  const causeList = useApi<Cause[]>('/causes');
  const causes = useMemo(() => new Map((causeList.data ?? []).map((c) => [c.code, c])), [causeList.data]);
  const personas = useApi<Persona[]>(me.isPersona ? '/auth/personas' : null);

  const [version, setVersion] = useState(0);
  const changed = useCallback(() => setVersion((v) => v + 1), []);
  // Records open as full pages with their own address, never as side sheets.
  const openProblem = useCallback((id: string) => go('problem', id), []);
  const openCustomer = useCallback((id: string) => go('customer', id), []);
  const ctx = useMemo(() => ({ me, version, changed, openProblem, openCustomer }), [me, version, changed, openProblem, openCustomer]);

  const leave = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    session.clear();
    onLeave();
  };
  const switchTo = async (id: string) => {
    const r = await api<{ token: string; user: Me; sandbox: string }>('/auth/persona', { method: 'POST', body: JSON.stringify({ id, sandbox: sandbox.get() }) });
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    session.set(r.token);
    sandbox.set(r.sandbox);
    go('search');
    onSwitch(r.user);
  };

  const scope = isManager
    ? 'every sector, both markets'
    : `${SECTOR[me.sector!].toLowerCase()}, ${me.markets.length === 1 ? MARKET[me.markets[0]] : 'both markets'}`;

  return (
    <ConsoleContext.Provider value={ctx}>
    <div className="console">
      <header className="bar">
        <p className="brand">Bookclub ops</p>
        <nav aria-label="Views">
          {tabs.map((t) => (
            <a key={t.id} href={href(t.id)} aria-current={page === t.id || (t.id === 'search' && page === 'customer') ? 'page' : undefined}>
              {t.label}
            </a>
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
          {!me.isPersona && (
            <a className="quiet" href={href('account')}>
              Password
            </a>
          )}
          <button type="button" className="quiet" onClick={leave}>
            {me.isPersona ? 'Change point of view' : 'Sign out'}
          </button>
        </div>
      </header>

      {me.isPersona && <Hint key={me.id} me={me} />}
      <main key={me.id}>
        {page === 'customer' && rest[0] ? (
          <CustomerPage key={rest[0]} id={rest[0]} section={rest[1]} sub={rest[2]} />
        ) : page === 'problem' && rest[0] ? (
          <div className="view">
            <p className="crumbs">
              <a href="#" onClick={(e) => { e.preventDefault(); history.back(); }}>Back</a>
            </p>
            <ProblemPanel key={rest[0]} id={rest[0]} />
          </div>
        ) : page === 'account' && !me.isPersona ? (
          <div className="view">
            <ChangePassword embedded onDone={() => go('search')} />
          </div>
        ) : (
          <>
        {tab === 'search' && <Customers />}
        {tab === 'overview' && <Overview causes={causes} />}
        {tab === 'work' && <WorkQueue />}
        {tab === 'logistics' && <LogisticsBoard />}
        {tab === 'finance' && <FinanceBoard />}
        {tab === 'commercial' && <CommercialBoard />}
        {tab === 'team' && <Team />}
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
        {tab === 'answer' && <AnswerQueue />}
          </>
        )}
      </main>

    </div>
    </ConsoleContext.Provider>
  );
}

/** What to try from each point of view. Dismissed per persona, remembered by the browser. */
const HINTS: Record<string, string> = {
  Management: 'Read the headline, then open “Problems to fix” and pick an owner. Every problem opens down to the customer it belongs to.',
  'Support (US)': 'Open Answer next: one conversation at a time with the reply drafted from the records. Or search a customer (try a patron), open Shipments and send a package, or Send again on one that arrived damaged. On Books, swap a book that has not left.',
  'Support (BR)': 'Open Answer next: one conversation at a time with the reply drafted from the records. Or search a customer (try a patron), open Shipments and send a package, or Send again on one that arrived damaged. On Books, swap a book that has not left.',
  Logistics: 'Check “Stock and packages” for titles running out, then work the oldest problem in your list. Asks from other teams show at the top.',
  Finance: 'Open a declined charge and resolve it with one of the common steps, then look at “Money at risk”.',
  Commercial: 'In “Catalog and members”, pick a title for a cycle that has none, and see why members left.',
  Registration: 'Open the address problem and fix the address: the held shipment is released and the problem closes.',
};

function Hint({ me }: { me: Me }) {
  const key = `bookclub-ops.hint.${me.name}`;
  const read = () => {
    try {
      return localStorage.getItem(key) === 'off';
    } catch {
      return false;
    }
  };
  const [off, setOff] = useState(read);
  const text = HINTS[me.name];
  if (!text || off) return null;
  return (
    <div className="hint-wrap">
      <aside className="hint" aria-label="Suggestion">
        <p>
          <strong>Try this:</strong> {text}
        </p>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            try {
              localStorage.setItem(key, 'off');
            } catch {
              // storage blocked: the hint comes back next time
            }
            setOff(true);
          }}
        >
          Got it
        </button>
      </aside>
    </div>
  );
}
