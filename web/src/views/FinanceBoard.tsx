import { useApi } from '../useApi';
import { useConsole } from '../context';
import { amount, day } from '../labels';

interface Finance {
  periodDays: number;
  markets: {
    market: string;
    currency: string;
    collectedCents: number;
    declinedCents: number;
    declinedCharges: number;
    recoveredCharges: number;
    recoveryRate: number | null;
    atRiskMonthlyCents: number;
    pastDue: { subscriptionId: string; customer: { id: string; email: string; name: string }; priceCents: number; interval: 'MONTH' | 'YEAR'; paidThrough: string | null }[];
  }[];
}

/** Money at risk: overdue subscriptions to chase, and how much of what was declined came back. */
export function FinanceBoard() {
  const { version, openCustomer } = useConsole();
  const { data, error } = useApi<Finance>('/sectors/finance', version);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading the money at risk…</p>;

  const overdue = data.markets.reduce((n, m) => n + m.pastDue.length, 0);
  const risk = data.markets.filter((m) => m.atRiskMonthlyCents).map((m) => amount(m.atRiskMonthlyCents, m.currency));

  return (
    <article className="view">
      <header className="lede">
        <h1>
          {overdue
            ? `${overdue} ${overdue === 1 ? 'subscription is' : 'subscriptions are'} overdue: ${risk.join(' and ')} a month at risk.`
            : 'No subscription is overdue.'}
        </h1>
        <p className="sub">Charges, declines and recoveries of the last {data.periodDays} days. A decline counts as recovered when a later charge from the same customer goes through.</p>
      </header>

      <table className="data">
        <thead>
          <tr>
            <th scope="col">Market</th>
            <th scope="col">Collected</th>
            <th scope="col">Declined</th>
            <th scope="col">Recovered</th>
            <th scope="col">At risk a month</th>
          </tr>
        </thead>
        <tbody>
          {data.markets.map((m) => (
            <tr key={m.market}>
              <th scope="row">{m.market}</th>
              <td>{amount(m.collectedCents, m.currency)}</td>
              <td>
                {amount(m.declinedCents, m.currency)}
                <span className="kind">{m.declinedCharges} charges</span>
              </td>
              <td>
                {m.recoveredCharges}
                <span className="kind">{m.recoveryRate === null ? 'nothing declined' : `${m.recoveryRate}% of declines`}</span>
              </td>
              <td className={m.atRiskMonthlyCents ? 'mark-caused' : undefined}>{amount(m.atRiskMonthlyCents, m.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {overdue > 0 && (
        <section aria-labelledby="overdue-title">
          <h2 id="overdue-title">Overdue subscriptions to chase</h2>
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Customer</th>
                <th scope="col">Market</th>
                <th scope="col">Plan</th>
                <th scope="col">Paid through</th>
              </tr>
            </thead>
            <tbody>
              {data.markets.flatMap((m) =>
                m.pastDue.map((s) => (
                  <tr key={s.subscriptionId}>
                    <td>
                      <button type="button" className="link" onClick={() => openCustomer(s.customer.id)}>
                        {s.customer.email}
                      </button>
                    </td>
                    <td>{m.market}</td>
                    <td>
                      {amount(s.priceCents, m.currency)} {s.interval === 'YEAR' ? 'a year' : 'a month'}
                    </td>
                    <td>{s.paidThrough ? day(s.paidThrough) : 'never paid'}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </section>
      )}
    </article>
  );
}
