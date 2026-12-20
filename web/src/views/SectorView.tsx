import type { Cause, IncidentView, Sector } from '../api';
import { FlowDiagram } from '../components/FlowDiagram';
import { amount, day, SECTOR, STATUS, usd } from '../labels';
import { useApi } from '../useApi';
import { useConsole } from '../context';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One sector's two jobs: fix what it causes, and know where what lands on it comes from.
 * `sector` is only passed by management; staff always get their own.
 */
export function SectorView({ causes, sector }: { causes: Map<string, Cause>; sector?: Sector }) {
  const { version, openProblem } = useConsole();
  const { data, error } = useApi<IncidentView>(`/incidents${sector ? `?sector=${sector}` : ''}`, version);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading the last 30 days…</p>;

  const own = data.scope.sector!;
  const describe = (code: string) => causes.get(code)?.description ?? code;
  // A cause that sometimes landed elsewhere and sometimes stayed here is still one line.
  const causedMap = new Map<string, (typeof data.byCause)[number]>();
  for (const c of data.byCause.filter((c) => c.relation === 'ORIGINATED' || c.relation === 'BOTH')) {
    const acc = causedMap.get(c.cause);
    causedMap.set(c.cause, acc ? { ...acc, count: acc.count + c.count, open: acc.open + c.open, costUsdCents: acc.costUsdCents + c.costUsdCents } : c);
  }
  const caused = [...causedMap.values()].sort((a, b) => b.count - a.count);
  const received = data.byCause.filter((c) => c.relation === 'SURFACED');
  const count = (rows: typeof caused) => rows.reduce((n, r) => n + r.count, 0);
  const cost = (rows: typeof caused) => rows.reduce((n, r) => n + r.costUsdCents, 0);
  const handedTo = data.flows.filter((f) => f.from === own && f.to !== own);

  return (
    <article className="view">
      <header className="lede">
        <p className="period">
          {day(data.period.from)} to {day(data.period.to)}
          {data.scope.markets ? `, ${data.scope.markets.join(' and ')} only` : ''}
        </p>
        <h1>
          {SECTOR[own]} caused {plural(count(caused), 'problem')} and received {plural(count(received), 'problem')} from elsewhere.
        </h1>
        {handedTo.length > 0 && (
          <p className="sub">
            Its own problems ended up with {handedTo.map((f) => `${SECTOR[f.to].toLowerCase()} (${f.count})`).join(', ')}.
          </p>
        )}
      </header>

      <div className="columns">
        <section className="ledger ledger-caused" aria-labelledby="caused-title">
          <h2 id="caused-title">
            Started here <span className="total">{usd(cost(caused))}</span>
          </h2>
          {caused.length ? (
            <ul>
              {caused.map((c) => (
                <li key={c.cause}>
                  <span className="what">
                    {describe(c.cause)}
                    {c.open > 0 && <span className="from"> {c.open} still open</span>}
                  </span>
                  <span className="count">{c.count}</span>
                  <span className="cost">{usd(c.costUsdCents)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">Nothing started here in this period.</p>
          )}
        </section>

        <section className="ledger ledger-landed" aria-labelledby="landed-title">
          <h2 id="landed-title">
            Landed here from elsewhere <span className="total">{usd(cost(received))}</span>
          </h2>
          {received.length ? (
            <ul>
              {received.map((c) => (
                <li key={`${c.cause}-${c.relation}`}>
                  <span className="what">
                    {describe(c.cause)} <span className="from">from {SECTOR[c.originSector].toLowerCase()}{c.open > 0 ? `, ${c.open} still open` : ''}</span>
                  </span>
                  <span className="count">{c.count}</span>
                  <span className="cost">{usd(c.costUsdCents)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">Nothing from other sectors in this period.</p>
          )}
        </section>
      </div>

      <section aria-labelledby="sector-flow-title">
        <h2 id="sector-flow-title">How {SECTOR[own].toLowerCase()} connects to the rest</h2>
        <FlowDiagram flows={data.flows} highlight={own} />
      </section>

      <section aria-labelledby="recent-title">
        <h2 id="recent-title">Latest problems</h2>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Market</th>
              <th scope="col">What happened</th>
              <th scope="col">Started in</th>
              <th scope="col">Landed on</th>
              <th scope="col">Status</th>
              <th scope="col">Cost</th>
            </tr>
          </thead>
          <tbody>
            {data.recent.slice(0, 15).map((r) => (
              <tr key={r.id}>
                <td>{day(r.at)}</td>
                <td>{r.market}</td>
                <td>
                  <button type="button" className="link" onClick={() => openProblem(r.id)}>
                    {describe(r.cause)}
                  </button>
                </td>
                <td className={r.originSector === own ? 'mark-caused' : undefined}>{SECTOR[r.originSector]}</td>
                <td className={r.surfacedIn === own ? 'mark-landed' : undefined}>{SECTOR[r.surfacedIn]}</td>
                <td>
                  <span className={`status status-${r.status.toLowerCase()}`}>{STATUS[r.status]}</span>
                </td>
                <td>{amount(r.costCents, r.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </article>
  );
}

export const SECTORS: Sector[] = ['FINANCE', 'LOGISTICS', 'REGISTRATION', 'COMMERCIAL', 'SUPPORT'];
