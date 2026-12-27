import { type FormEvent, useState } from 'react';
import { api, type Me, type Persona, sandbox, session } from './api';
import { personaScope } from './labels';
import { useApi } from './useApi';
import { ThemeToggle } from './theme';

type Entered = { token: string; user: Me; sandbox?: string | null };

/**
 * The demo lets a visitor pick a point of view; the real deployment asks for a password.
 * Which one shows depends on whether the API offers personas.
 */
export function Landing({ onEnter }: { onEnter: (user: Me) => void }) {
  const personas = useApi<Persona[]>('/auth/personas');
  const [staff, setStaff] = useState(false); // demo: a team member signs in instead of picking a persona
  const enter = (r: Entered) => {
    session.set(r.token);
    sandbox.set(r.sandbox);
    onEnter(r.user);
  };

  return (
    <main className="landing">
      <ThemeToggle className="landing-theme" />
      <section className="landing-intro">
        <p className="brand">Bookclub ops</p>
        <h1>Every problem starts in one place and lands in another.</h1>
        <p>
          This is the operations console of a fictional book club company with subscribers in the US and Brazil. It records every operational
          problem twice: where it started and which team had to deal with it. Each team sees its own two lists.
        </p>
        {personas.data && <p className="muted">The company runs on a simulated calendar, so the data moves like a real operation. Anything you change here is kept for you only, for 24 hours.</p>}
        {personas.data && <Tries personas={personas.data} onEnter={enter} />}
      </section>
      {personas.loading ? null : personas.data && !staff ? (
        <div>
          <PersonaPicker personas={personas.data} onEnter={enter} />
          <p className="staff-link">
            Work here?{' '}
            <button type="button" className="link" onClick={() => setStaff(true)}>
              Sign in with your account
            </button>
          </p>
        </div>
      ) : (
        <div>
          <SignIn onEnter={enter} />
          {personas.data && (
            <p className="staff-link">
              <button type="button" className="link" onClick={() => setStaff(false)}>
                Back to the demo points of view
              </button>
            </p>
          )}
        </div>
      )}
    </main>
  );
}

/** Three short stories that show the point of the system, each one starting in the right seat. */
const TRIES = [
  {
    persona: 'Support (US)',
    title: 'A package never arrived.',
    steps: 'Open the Support queue, click the customer, and use “Ask another team” to ask Logistics. Then switch to Logistics: the ask is at the top of their list, with its deadline.',
  },
  {
    persona: 'Registration',
    title: 'An incomplete address is holding a shipment.',
    steps: 'Open the problem and fix the address. The shipment is released and the problem closes; switch to Management and Registration has nothing left to fix.',
  },
  {
    persona: 'Commercial',
    title: 'Why are members leaving?',
    steps: 'Open “Catalog and members”: reasons are split into what a team can act on and what it cannot. Pick a title for a cycle that has none.',
  },
];

function Tries({ personas, onEnter }: { personas: Persona[]; onEnter: (r: Entered) => void }) {
  const go = (name: string) => {
    const p = personas.find((x) => x.name === name);
    if (!p) return;
    api<Entered>('/auth/persona', { method: 'POST', body: JSON.stringify({ id: p.id, sandbox: sandbox.get() }) }).then(onEnter);
  };
  return (
    <section className="tries" aria-labelledby="tries-title">
      <h2 id="tries-title">Three things to try</h2>
      <ol>
        {TRIES.map((t) => (
          <li key={t.title}>
            <button type="button" className="link" onClick={() => go(t.persona)}>
              {t.title}
            </button>{' '}
            <span className="muted">As {t.persona}.</span> {t.steps}
          </li>
        ))}
      </ol>
    </section>
  );
}

function PersonaPicker({ personas, onEnter }: { personas: Persona[]; onEnter: (r: Entered) => void }) {
  const [error, setError] = useState<string>();
  const pick = (id: string) =>
    api<Entered>('/auth/persona', { method: 'POST', body: JSON.stringify({ id, sandbox: sandbox.get() }) })
      .then(onEnter)
      .catch((e: Error) => setError(e.message));
  const order = (p: Persona) => (p.role === 'MANAGER' ? 0 : 1);

  return (
    <section className="register" aria-labelledby="register-title">
      <h2 id="register-title">Choose who you are today</h2>
      <ul>
        {[...personas].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name)).map((p) => (
          <li key={p.id}>
            <button type="button" onClick={() => pick(p.id)}>
              <span className="register-name">{p.name}</span>
              <span className="register-scope">{personaScope(p)}</span>
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function SignIn({ onEnter }: { onEnter: (r: Entered) => void }) {
  const [error, setError] = useState<string>();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    api<Entered>('/auth/login', { method: 'POST', body: JSON.stringify({ email: form.get('email'), password: form.get('password') }) })
      .then(onEnter)
      .catch((err: Error) => setError(err.message));
  };
  return (
    <form className="register signin" onSubmit={submit}>
      <h2>Sign in</h2>
      <label>
        E-mail
        <input name="email" type="email" autoComplete="username" required />
      </label>
      <label>
        Password
        <input name="password" type="password" autoComplete="current-password" required />
      </label>
      <button type="submit">Sign in</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/** First sign-in with a temporary password. */
export function ChangePassword({ onDone, embedded = false }: { onDone: () => void; embedded?: boolean }) {
  const [error, setError] = useState<string>();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    api('/auth/password', { method: 'POST', body: JSON.stringify({ current: form.get('current'), next: form.get('next') }) })
      .then(onDone)
      .catch((err: Error) => setError(err.message));
  };
  const form = (
    <form className="register signin" onSubmit={submit}>
      <h2>{embedded ? 'Change your password' : 'Choose your own password'}</h2>
      <p className="muted">
        {embedded ? 'Your other sessions are signed out.' : 'You signed in with a temporary password.'} Use at least 12 characters; a short sentence works well.
      </p>
      <label>
        {embedded ? 'Current password' : 'Temporary password'}
        <input name="current" type="password" autoComplete="current-password" required />
      </label>
      <label>
        New password
        <input name="next" type="password" autoComplete="new-password" minLength={12} required />
      </label>
      <button type="submit">Save password</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
  if (embedded) return form;
  return (
    <main className="landing">
      <ThemeToggle className="landing-theme" />
      {form}
    </main>
  );
}
