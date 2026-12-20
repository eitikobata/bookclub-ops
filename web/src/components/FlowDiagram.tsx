import { useState } from 'react';
import type { IncidentView, Sector } from '../api';
import { SECTOR, usd } from '../labels';

type Flow = IncidentView['flows'][number];

const W = 760;
const NODE_W = 14;
const GAP = 18;
const LABEL = 150;

/**
 * Where operational problems start (left) and the sector that had to deal with them (right).
 * Band width is cost. A band that stays in the same sector is a problem a sector made for
 * itself; the long diagonal bands are work one sector hands to another.
 */
export function FlowDiagram({ flows, highlight }: { flows: Flow[]; highlight?: Sector | null }) {
  const [hover, setHover] = useState<string | null>(null);
  const total = flows.reduce((n, f) => n + f.costUsdCents, 0);
  if (!total) return <p className="empty">No problems recorded in this period.</p>;

  const sum = (key: 'from' | 'to') => {
    const m = new Map<Sector, number>();
    for (const f of flows) m.set(f[key], (m.get(f[key]) ?? 0) + f.costUsdCents);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const left = sum('from');
  const right = sum('to');
  const nodes = Math.max(left.length, right.length);
  const H = 360;
  const scale = (H - GAP * (nodes - 1)) / total;

  const place = (list: [Sector, number][]) => {
    const pos = new Map<Sector, { y: number; h: number; used: number }>();
    let y = 0;
    for (const [s, v] of list) {
      const h = Math.max(v * scale, 2);
      pos.set(s, { y, h, used: 0 });
      y += h + GAP;
    }
    return pos;
  };
  const L = place(left);
  const R = place(right);
  const x0 = LABEL + NODE_W;
  const x1 = W - LABEL - NODE_W;

  const bands = [...flows]
    .sort((a, b) => left.findIndex((l) => l[0] === a.from) - left.findIndex((l) => l[0] === b.from) || right.findIndex((r) => r[0] === a.to) - right.findIndex((r) => r[0] === b.to))
    .map((f) => {
      const h = Math.max(f.costUsdCents * scale, 1.5);
      const a = L.get(f.from)!;
      const b = R.get(f.to)!;
      const ya = a.y + a.used + h / 2;
      const yb = b.y + b.used + h / 2;
      a.used += h;
      b.used += h;
      const mid = (x0 + x1) / 2;
      return { f, h, d: `M${x0},${ya} C${mid},${ya} ${mid},${yb} ${x1},${yb}`, key: `${f.from}>${f.to}` };
    });

  const dim = (f: Flow) => (highlight ? f.from !== highlight && f.to !== highlight : hover ? hover !== `${f.from}>${f.to}` : false);
  const active = bands.find((b) => b.key === hover);

  return (
    <figure className="flow">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Cost of problems by the sector where they started and the sector that received them">
        {bands.map((b) => (
          <path
            key={b.key}
            d={b.d}
            className={`band ${b.f.from === 'EXTERNAL' ? 'band-external' : b.f.from === b.f.to ? 'band-self' : 'band-handoff'}${dim(b.f) ? ' band-dim' : ''}`}
            strokeWidth={b.h}
            onMouseEnter={() => setHover(b.key)}
            onMouseLeave={() => setHover(null)}
          >
            <title>{`${SECTOR[b.f.from]} → ${SECTOR[b.f.to]}: ${b.f.count} problems, ${usd(b.f.costUsdCents)}`}</title>
          </path>
        ))}
        {left.map(([s, v]) => {
          const p = L.get(s)!;
          return (
            <g key={`l-${s}`}>
              <rect x={LABEL} y={p.y} width={NODE_W} height={p.h} className="node node-origin" />
              <text x={LABEL - 10} y={p.y + p.h / 2} className="node-label" textAnchor="end" dominantBaseline="middle">
                {SECTOR[s]} <tspan className="node-value">{usd(v)}</tspan>
              </text>
            </g>
          );
        })}
        {right.map(([s, v]) => {
          const p = R.get(s)!;
          return (
            <g key={`r-${s}`}>
              <rect x={x1} y={p.y} width={NODE_W} height={p.h} className="node node-landed" />
              <text x={x1 + NODE_W + 10} y={p.y + p.h / 2} className="node-label" dominantBaseline="middle">
                {SECTOR[s]} <tspan className="node-value">{usd(v)}</tspan>
              </text>
            </g>
          );
        })}
      </svg>
      <ul className="flow-legend" aria-label="Band colors">
        <li className="legend-handoff">Handed to another team</li>
        <li className="legend-self">Stayed with the team that caused it</li>
        <li className="legend-external">Caused outside the company</li>
      </ul>
      <figcaption>
        <span>Started in</span>
        <span className="flow-readout" aria-live="polite">
          {active ? `${SECTOR[active.f.from]} to ${SECTOR[active.f.to]}: ${active.f.count} problems, ${usd(active.f.costUsdCents)}` : 'Point at a band to read it'}
        </span>
        <span>Landed on</span>
      </figcaption>
    </figure>
  );
}
