import { useState } from 'react';
import type { Problem, Sector, WorkQueue as Queue } from '../api';
import { useConsole } from '../context';
import { age, amount, KIND, SECTOR, STATUS } from '../labels';
import { useApi } from '../useApi';
import { AskList } from './Handoffs';

const SECTORS: Sector[] = ['REGISTRATION', 'LOGISTICS', 'FINANCE', 'COMMERCIAL', 'SUPPORT'];

/**
 * What the sector has to fix, oldest first. The headline answers "how much is waiting and for
 * how long"; each row opens the problem with its customer and its history.
 */
export function WorkQueue() {
  const { me, version, openProblem, openCustomer } = useConsole();
  const manager = me.role !== 'STAFF';
  const [status, setStatus] = useState<'active' | 'RESOLVED'>('active');
  const [sector, setSector] = useState<Sector | 'ALL'>('ALL');
  const query = new URLSearchParams({ status, ...(manager && sector !== 'ALL' ? { sector } : {}) });
  const { data, error } = useApi<Queue>(`/work?${query}`, version);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading the work list…</p>;

  const todo = data.counts.OPEN + data.counts.IN_PROGRESS;
  const oldest = status === 'active' ? data.items[0] : undefined;
  const whose = data.owner ? SECTOR[data.owner] : 'Every sector';

  return (
    <article className="view">
      <header className="lede">
        <h1>
          {todo === 0
            ? `${whose} has nothing left to fix.`
            : `${whose} has ${todo} ${todo === 1 ? 'problem' : 'problems'} to fix${oldest ? `; the oldest has waited ${age(oldest.at, data.now)}.` : '.'}`}
        </h1>
        <p className="sub">
          {data.counts.IN_PROGRESS} in progress, {data.counts.OPEN} not started yet, {data.counts.RESOLVED} resolved.
          {me.isPersona && ' In this demo your changes are kept for you only, for 24 hours.'}
        </p>
      </header>

      <AskList box="inbox" title={manager ? 'Asks between teams' : `Asked of ${whose.toLowerCase()}`} />
      {!manager && <AskList box="sent" title={`Asked by ${whose.toLowerCase()}`} />}

      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Show">
          <button type="button" aria-pressed={status === 'active'} onClick={() => setStatus('active')}>
            To do
          </button>
          <button type="button" aria-pressed={status === 'RESOLVED'} onClick={() => setStatus('RESOLVED')}>
            Resolved
          </button>
        </div>
        {manager && (
          <label className="inline-field">
            Owner
            <select value={sector} onChange={(e) => setSector(e.target.value as Sector | 'ALL')}>
              <option value="ALL">Every sector</option>
              {SECTORS.map((s) => (
                <option key={s} value={s}>
                  {SECTOR[s]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {data.items.length === 0 ? (
        <p className="empty">{status === 'active' ? 'Nothing waiting. New problems show up here as they happen.' : 'Nothing resolved yet.'}</p>
      ) : (
        <table className="data work">
          <thead>
            <tr>
              <th scope="col">{status === 'active' ? 'Waiting' : 'Resolved'}</th>
              <th scope="col">Problem</th>
              <th scope="col">Landed on</th>
              {!data.owner && <th scope="col">Owner</th>}
              <th scope="col">Customer</th>
              <th scope="col">Status</th>
              <th scope="col">Cost</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((p) => (
              <Row key={p.id} p={p} now={data.now} showOwner={!data.owner} onOpen={() => openProblem(p.id)} onCustomer={openCustomer} />
            ))}
          </tbody>
        </table>
      )}
    </article>
  );
}

function Row({ p, now, showOwner, onOpen, onCustomer }: { p: Problem; now: string; showOwner: boolean; onOpen: () => void; onCustomer: (id: string) => void }) {
  return (
    <tr>
      <td>{p.status === 'RESOLVED' && p.resolvedAt ? `${age(p.at, p.resolvedAt)} to fix` : age(p.at, now)}</td>
      <td>
        <button type="button" className="link" onClick={onOpen}>
          {p.causeDescription}
        </button>
        <span className="kind">
          {KIND[p.kind] ?? p.kind}, {p.market}
        </span>
      </td>
      <td>{SECTOR[p.surfacedIn]}</td>
      {showOwner && <td>{SECTOR[p.ownerSector]}</td>}
      <td>
        {p.customer ? (
          <button type="button" className="link" onClick={() => onCustomer(p.customer!.id)}>
            {p.customer.email}
          </button>
        ) : (
          <span className="muted">Many customers</span>
        )}
      </td>
      <td>
        <span className={`status status-${p.status.toLowerCase()}`}>{STATUS[p.status]}</span>
        {p.changedByYou && <span className="kind">changed by you</span>}
      </td>
      <td>{amount(p.costCents, p.currency)}</td>
    </tr>
  );
}
