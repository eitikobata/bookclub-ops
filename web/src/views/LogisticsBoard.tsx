import { useApi } from '../useApi';
import { useConsole } from '../context';

interface Logistics {
  lowStockThreshold: number;
  stuckAfterDays: number;
  stock: { sku: string; title: string; onHand: number; reserved: number; available: number; waitingForStock: number; low: boolean }[];
  deliveries: { market: string; shipped: number; delivered: number; inTransit: number; lost: number; returned: number; stuckInTransit: number; failureRate: number }[];
}

/** The two things logistics checks before packing: do we have the books, and are packages arriving. */
export function LogisticsBoard() {
  const { version } = useConsole();
  const { data, error } = useApi<Logistics>('/sectors/logistics', version);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading stock and packages…</p>;

  const low = data.stock.filter((s) => s.low);
  const waiting = data.stock.reduce((n, s) => n + s.waitingForStock, 0);
  const stuck = data.deliveries.reduce((n, d) => n + d.stuckInTransit, 0);

  return (
    <article className="view">
      <header className="lede">
        <h1>
          {low.length
            ? `${low.length} ${low.length === 1 ? 'title is' : 'titles are'} at ${data.lowStockThreshold} copies or fewer${waiting ? `, and ${waiting} ${waiting === 1 ? 'reader waits' : 'readers wait'} for stock.` : '.'}`
            : waiting
              ? `${waiting} ${waiting === 1 ? 'reader waits' : 'readers wait'} for stock.`
              : 'Every title has enough copies.'}
        </h1>
        <p className="sub">
          {stuck ? `${stuck} ${stuck === 1 ? 'package has' : 'packages have'} been in transit for more than ${data.stuckAfterDays} days.` : `No package has been in transit for more than ${data.stuckAfterDays} days.`}
        </p>
      </header>

      <section aria-labelledby="stock-title">
        <h2 id="stock-title">Stock, most urgent first</h2>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Title</th>
              <th scope="col">In the warehouse</th>
              <th scope="col">Set aside</th>
              <th scope="col">Free</th>
              <th scope="col">Waiting for stock</th>
            </tr>
          </thead>
          <tbody>
            {data.stock.map((s) => (
              <tr key={s.sku}>
                <th scope="row">
                  {s.title}
                  <span className="kind">{s.sku}</span>
                </th>
                <td>{s.onHand}</td>
                <td>{s.reserved}</td>
                <td className={s.low ? 'mark-caused' : undefined}>{s.available}</td>
                <td className={s.waitingForStock ? 'mark-caused' : undefined}>{s.waitingForStock}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section aria-labelledby="deliveries-title">
        <h2 id="deliveries-title">Packages sent in the last 30 days</h2>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Market</th>
              <th scope="col">Sent</th>
              <th scope="col">Delivered</th>
              <th scope="col">On the way</th>
              <th scope="col">Lost</th>
              <th scope="col">Returned</th>
              <th scope="col">Did not arrive</th>
              <th scope="col">Stuck in transit</th>
            </tr>
          </thead>
          <tbody>
            {data.deliveries.map((d) => (
              <tr key={d.market}>
                <th scope="row">{d.market}</th>
                <td>{d.shipped}</td>
                <td>{d.delivered}</td>
                <td>{d.inTransit}</td>
                <td>{d.lost}</td>
                <td>{d.returned}</td>
                <td>{d.failureRate}%</td>
                <td className={d.stuckInTransit ? 'mark-caused' : undefined}>{d.stuckInTransit}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </article>
  );
}
