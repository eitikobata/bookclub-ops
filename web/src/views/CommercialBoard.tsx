import { useState } from 'react';
import { api, type Sector } from '../api';
import { useConsole } from '../context';
import { amount, day, SECTOR } from '../labels';
import { useApi } from '../useApi';

interface Commercial {
  upcoming: {
    id: string;
    club: string;
    market: string;
    number: number;
    startsAt: string;
    title: string | null;
    pickedByYou: boolean;
    opened: boolean;
    canPick: boolean;
    candidates: { id: string; name: string }[];
  }[];
  subscribers: { market: string; currency: string; total: number; started: number; ended: number; byClub: { club: string; count: number }[] }[];
  reasons: { cause: string; description: string; originSector: Sector; count: number }[];
  projection: { market: string; currency: string; mrrCents: number; netChange: number; projectedMrrCents: number }[];
}

/**
 * Commercial: what ships next and what still needs a title, how many members each club has,
 * why people leave (what a team could act on and what it could not), and where recurring
 * revenue goes if the last 30 days repeat.
 */
export function CommercialBoard() {
  const { version, changed } = useConsole();
  const { data, error } = useApi<Commercial>('/sectors/commercial', version);
  const [msg, setMsg] = useState<string>();
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading the catalog…</p>;

  const toPick = data.upcoming.filter((c) => !c.title && c.canPick).length;
  const left = data.reasons.reduce((n, r) => n + r.count, 0);
  const actionable = data.reasons.filter((r) => r.originSector !== 'EXTERNAL').reduce((n, r) => n + r.count, 0);

  const pick = async (cycleId: string, titleId: string) => {
    try {
      const r = await api<{ title: string; sandbox: boolean }>(`/sectors/commercial/cycles/${cycleId}/title`, { method: 'POST', body: JSON.stringify({ titleId }) });
      setMsg(r.sandbox ? `${r.title} picked in your demo copy.` : `${r.title} picked.`);
      changed();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  return (
    <article className="view">
      <header className="lede">
        <h1>
          {toPick ? `${toPick} upcoming ${toPick === 1 ? 'cycle needs' : 'cycles need'} a title. ` : ''}
          {left ? `${actionable} of the ${left} members who left in 30 days gave a reason a team can act on.` : 'Nobody left in the last 30 days.'}
        </h1>
      </header>

      <section aria-labelledby="next-title">
        <h2 id="next-title">Current and next cycles</h2>
        {msg && <p className="ok">{msg}</p>}
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Starts</th>
              <th scope="col">Club</th>
              <th scope="col">Market</th>
              <th scope="col">Title</th>
            </tr>
          </thead>
          <tbody>
            {data.upcoming.map((c) => (
              <tr key={c.id}>
                <td>{day(c.startsAt)}</td>
                <td>
                  {c.club}
                  <span className="kind">cycle {c.number}</span>
                </td>
                <td>{c.market}</td>
                <td>
                  {c.canPick ? (
                    <select aria-label={`Title for ${c.club} cycle ${c.number} in ${c.market}`} value="" onChange={(e) => e.target.value && pick(c.id, e.target.value)}>
                      <option value="">{c.title ? `${c.title} (change)` : 'Pick a title'}</option>
                      {c.candidates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    (c.title ?? <span className="error-text">No title yet</span>)
                  )}
                  {c.pickedByYou && <span className="kind">picked by you in this demo</span>}
                  {c.opened && <span className="kind">copies already set aside</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section aria-labelledby="leave-title">
        <h2 id="leave-title">Why members left in the last 30 days</h2>
        {data.reasons.length ? (
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Reason</th>
                <th scope="col">Members</th>
                <th scope="col">Who can act</th>
              </tr>
            </thead>
            <tbody>
              {data.reasons.map((r) => (
                <tr key={r.cause}>
                  <td>{r.description}</td>
                  <td>{r.count}</td>
                  <td className={r.originSector === 'EXTERNAL' ? 'muted' : undefined}>{r.originSector === 'EXTERNAL' ? 'No team: outside our control or not said' : SECTOR[r.originSector]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="empty">Nobody left.</p>
        )}
      </section>

      <section aria-labelledby="members-title">
        <h2 id="members-title">Members and where recurring revenue is heading</h2>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Market</th>
              <th scope="col">Members</th>
              <th scope="col">Joined / left, 30 days</th>
              <th scope="col">Recurring revenue now</th>
              <th scope="col">In 30 days at this pace</th>
            </tr>
          </thead>
          <tbody>
            {data.subscribers.map((s) => {
              const p = data.projection.find((x) => x.market === s.market)!;
              return (
                <tr key={s.market}>
                  <th scope="row">{s.market}</th>
                  <td>
                    {s.total}
                    <span className="kind">{s.byClub.map((b) => `${b.club.split(':')[0]} ${b.count}`).join(', ')}</span>
                  </td>
                  <td>
                    {s.started} / {s.ended}
                  </td>
                  <td>{amount(p.mrrCents, p.currency)}</td>
                  <td className={p.netChange < 0 ? 'mark-caused' : undefined}>
                    {amount(p.projectedMrrCents, p.currency)}
                    <span className="kind">
                      {p.netChange > 0 ? '+' : ''}
                      {p.netChange}%
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="sub">A projection, not a forecast: it repeats the last 30 days of joins and cancellations once.</p>
      </section>
    </article>
  );
}
