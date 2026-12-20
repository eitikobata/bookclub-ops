import type { Cause, IncidentView, Market, Overview as OverviewData } from '../api';
import { FlowDiagram } from '../components/FlowDiagram';
import { amount, day, pct, SECTOR, usd } from '../labels';
import { useApi } from '../useApi';
import { useConsole } from '../context';

const hours = (h: number | null) => (h === null ? 'no data' : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`);

export function Overview({ causes }: { causes: Map<string, Cause> }) {
  const { version } = useConsole();
  const metrics = useApi<OverviewData>('/metrics', version);
  const incidents = useApi<IncidentView>('/incidents', version);
  if (metrics.error || incidents.error) return <p className="error">{metrics.error ?? incidents.error}</p>;
  if (!metrics.data || !incidents.data) return <p className="loading">Loading the last 30 days…</p>;

  const m = metrics.data;
  const focus = m.focus;
  const markets = Object.keys(m.markets) as Market[];

  return (
    <article className="view">
      <header className="lede">
        <p className="period">
          {day(m.period.from)} to {day(m.period.to)}
        </p>
        {focus ? (
          <h1>
            {SECTOR[focus.sector]} is where most internal cost starts: {pct(focus.shareOfInternalCost)} of it, {usd(focus.costUsdCents)}, mostly{' '}
            {(causes.get(focus.mainCause)?.description ?? focus.mainCause).toLowerCase()}.
          </h1>
        ) : (
          <h1>No internal problems in this period.</h1>
        )}
        <p className="sub">
          Every problem is counted twice: in the sector that caused it and in the sector that had to deal with it. Fix the left side to empty the right side.
        </p>
      </header>

      <section aria-labelledby="flow-title">
        <h2 id="flow-title">Where problems start and where they land</h2>
        <FlowDiagram flows={incidents.data.flows} />
      </section>

      <section aria-labelledby="owners-title">
        <h2 id="owners-title">Who is fixing what</h2>
        <p className="sub">Problems from these 30 days, by the sector that has to act: the one that caused them, or the one they landed on when a third party did.</p>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Owner</th>
              <th scope="col">Not started</th>
              <th scope="col">In progress</th>
              <th scope="col">Resolved</th>
              <th scope="col">Typical time to resolve</th>
            </tr>
          </thead>
          <tbody>
            {incidents.data.owners.map((o) => (
              <tr key={o.sector}>
                <th scope="row">{SECTOR[o.sector]}</th>
                <td className={o.open ? 'mark-caused' : undefined}>{o.open}</td>
                <td>{o.inProgress}</td>
                <td>{o.resolved}</td>
                <td>{hours(o.medianHoursToResolve)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section aria-labelledby="markets-title">
        <h2 id="markets-title">Markets</h2>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Market</th>
              <th scope="col">Revenue</th>
              <th scope="col">Recurring revenue</th>
              <th scope="col">Subscribers</th>
              <th scope="col">Churn</th>
              <th scope="col">Declined charges</th>
            </tr>
          </thead>
          <tbody>
            {markets.map((code) => {
              const k = m.markets[code];
              return (
                <tr key={code}>
                  <th scope="row">{code === 'US' ? 'United States' : 'Brazil'}</th>
                  <td>{amount(k.revenueCents, k.currency)}</td>
                  <td>{amount(k.mrrCents, k.currency)} a month</td>
                  <td>
                    {k.subscriptions.activeAtEnd} <span className="muted">(+{k.subscriptions.new}, −{k.subscriptions.canceled})</span>
                  </td>
                  <td>{pct(k.subscriptions.churnRate)}</td>
                  <td>{pct(k.charges.failureRate)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section aria-labelledby="support-title">
        <h2 id="support-title">Support</h2>
        <p className="statement">
          {m.support.opened} conversations. {pct(m.support.shareCausedByInternalFailures)} were caused by a failure in another sector of the company.
        </p>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Market</th>
              <th scope="col">Conversations</th>
              <th scope="col">First answer (median)</th>
              <th scope="col">Solved in (median)</th>
              <th scope="col">Reopened</th>
            </tr>
          </thead>
          <tbody>
            {(Object.keys(m.support.byMarket) as Market[]).map((code) => {
              const s = m.support.byMarket[code];
              return (
                <tr key={code}>
                  <th scope="row">{code === 'US' ? 'United States' : 'Brazil'}</th>
                  <td>{s.opened}</td>
                  <td>{hours(s.medianFirstResponseHours)}</td>
                  <td>{hours(s.medianResolutionHours)}</td>
                  <td>{pct(s.reopenRate)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </article>
  );
}
