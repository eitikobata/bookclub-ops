import { type FormEvent, useState } from 'react';
import { api, type Market, type Me, type Role, type Sector } from '../api';
import { useConsole } from '../context';
import { SECTOR } from '../labels';
import { useApi } from '../useApi';

const SECTORS: Sector[] = ['SUPPORT', 'LOGISTICS', 'FINANCE', 'COMMERCIAL', 'REGISTRATION'];
const ROLE: Record<Role, string> = { ADMIN: 'Admin', MANAGER: 'Management', STAFF: 'Team member' };

type Member = Me & { active: boolean };

/**
 * Who can use the console and what each one sees. Staff belong to one sector and, optionally,
 * one market; management sees everything; admins also manage this list.
 */
export function Team() {
  const { me, version, changed } = useConsole();
  const { data, error } = useApi<Member[]>('/users', version);
  const [created, setCreated] = useState<{ email: string; password: string }>();

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading the team…</p>;
  const people = data.filter((u) => !u.isPersona);

  return (
    <article className="view">
      <header className="lede">
        <h1>
          {people.length} {people.length === 1 ? 'person has' : 'people have'} access, {people.filter((u) => u.active).length} active.
        </h1>
        <p className="sub">Each team member sees one sector, in both markets or in one. Management sees every sector. Admins also manage this list.</p>
      </header>

      <section aria-labelledby="add-title">
        <h2 id="add-title">Add someone</h2>
        <AddMember
          onCreated={(email, password) => {
            setCreated({ email, password });
            changed();
          }}
        />
        {created && (
          <div className="handover" role="status">
            <p>
              <strong>{created.email}</strong> can sign in with this temporary password. It is shown only once; send it by a private channel. They choose their own on the first sign-in.
            </p>
            <p className="secret">
              <code>{created.password}</code>{' '}
              <button type="button" onClick={() => navigator.clipboard?.writeText(created.password)}>
                Copy
              </button>
            </p>
          </div>
        )}
      </section>

      <section aria-labelledby="people-title">
        <h2 id="people-title">People</h2>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Access</th>
              <th scope="col">Markets</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {people.map((u) => (
              <Row key={u.id} u={u} self={u.id === me.id} onChanged={changed} />
            ))}
          </tbody>
        </table>
      </section>
    </article>
  );
}

function Row({ u, self, onChanged }: { u: Member; self: boolean; onChanged: () => void }) {
  const [err, setErr] = useState<string>();
  const patch = async (body: object) => {
    setErr(undefined);
    try {
      await api(`/users/${u.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const access = u.role === 'STAFF' ? `STAFF:${u.sector}` : u.role;
  return (
    <tr className={u.active ? undefined : 'muted'}>
      <td>
        {u.name}
        {self && ' (you)'}
        <span className="kind">{u.email}</span>
        {u.mustChangePassword && <span className="kind">has not chosen a password yet</span>}
      </td>
      <td>
        <select
          aria-label={`Access for ${u.name}`}
          value={access}
          onChange={(e) => {
            const [role, sector] = e.target.value.split(':');
            patch({ role, sector: sector ?? null });
          }}
        >
          <option value="ADMIN">{ROLE.ADMIN}</option>
          <option value="MANAGER">{ROLE.MANAGER}</option>
          {SECTORS.map((s) => (
            <option key={s} value={`STAFF:${s}`}>
              {SECTOR[s]}
            </option>
          ))}
        </select>
        {err && <span className="kind error-text">{err}</span>}
      </td>
      <td>
        <select aria-label={`Markets for ${u.name}`} value={u.markets.length === 1 ? u.markets[0] : 'ALL'} onChange={(e) => patch({ markets: e.target.value === 'ALL' ? [] : [e.target.value] })}>
          <option value="ALL">Both</option>
          <option value="US">US only</option>
          <option value="BR">Brazil only</option>
        </select>
      </td>
      <td>
        {u.active ? 'Active' : 'No access'}{' '}
        <button type="button" className="quiet" onClick={() => patch({ active: !u.active })}>
          {u.active ? 'Remove access' : 'Give access back'}
        </button>
      </td>
    </tr>
  );
}

function AddMember({ onCreated }: { onCreated: (email: string, password: string) => void }) {
  const [access, setAccess] = useState('STAFF:SUPPORT');
  const [market, setMarket] = useState<'ALL' | Market>('ALL');
  const [err, setErr] = useState<string>();
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const [role, sector] = access.split(':');
    setErr(undefined);
    try {
      const r = await api<{ user: { email: string }; temporaryPassword: string }>('/users', {
        method: 'POST',
        body: JSON.stringify({ email: f.get('email'), name: f.get('name'), role, sector: sector ?? null, markets: market === 'ALL' ? [] : [market] }),
      });
      form.reset();
      onCreated(r.user.email, r.temporaryPassword);
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };
  return (
    <form className="address-form" onSubmit={submit}>
      <label>
        Name
        <input name="name" required autoComplete="off" />
      </label>
      <label>
        E-mail
        <input name="email" type="email" required autoComplete="off" />
      </label>
      <label>
        Access
        <select value={access} onChange={(e) => setAccess(e.target.value)}>
          {SECTORS.map((s) => (
            <option key={s} value={`STAFF:${s}`}>
              {SECTOR[s]}
            </option>
          ))}
          <option value="MANAGER">{ROLE.MANAGER}</option>
          <option value="ADMIN">{ROLE.ADMIN}</option>
        </select>
      </label>
      <label>
        Markets
        <select value={market} onChange={(e) => setMarket(e.target.value as 'ALL' | Market)}>
          <option value="ALL">Both</option>
          <option value="US">US only</option>
          <option value="BR">Brazil only</option>
        </select>
      </label>
      <div className="actions wide">
        <button type="submit" className="primary">
          Add and create a temporary password
        </button>
      </div>
      {err && <p className="wide error">{err}</p>}
    </form>
  );
}
