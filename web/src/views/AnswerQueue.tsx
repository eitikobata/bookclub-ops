import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { useConsole } from '../context';
import { CHANNEL, REASON, when } from '../labels';
import { href } from '../router';

interface Prepared {
  done: false;
  open: number;
  ticket: { id: string; reason: string; channel: string; provider: string; openedAt: string; subject: string | null; message: string | null; cause: string | null; market: string };
  customer: { id: string; name: string | null; email: string } | null;
  facts: { label: string; value: string }[];
  situation: { key: string; title: string };
  draft: { text: string; missing: string[]; variant: number; variants: number };
  rules: { code: string; title: string; body: string }[];
  checks: string[];
}
type Next = Prepared | { done: true; open: number };
interface Found {
  rules: { code: string; title: string; body: string }[];
  templates: { key: string; title: string; text: string }[];
}

/**
 * One conversation at a time: the customer's message, what the records say, a reply already
 * drafted for the situation, the policies that apply and what to check. The agent edits and
 * sends, or skips. Built so the next answer is never more than one click away.
 */
export function AnswerQueue() {
  const { changed } = useConsole();
  const [item, setItem] = useState<Next>();
  const [skipped, setSkipped] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [resolve, setResolve] = useState(true);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [error, setError] = useState<string>();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found>();

  const load = useCallback(async (skip: string[]) => {
    setError(undefined);
    try {
      const next = await api<Next>(`/assist/next${skip.length ? `?skip=${skip.join(',')}` : ''}`);
      setItem(next);
      if (!next.done) {
        setText(next.draft.text);
        setResolve(true);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load([]);
  }, [load]);

  if (error) return <p className="error">{error}</p>;
  if (!item) return <p className="loading">Getting the next conversation…</p>;
  if (item.done) {
    return (
      <section className="answer-done">
        <h2>Nothing waiting</h2>
        <p className="sub">{skipped.length ? `You skipped ${skipped.length}; they are still open.` : 'Every open conversation has an answer.'}</p>
        {skipped.length > 0 && (
          <button type="button" onClick={() => { setSkipped([]); void load([]); }}>
            Go through the skipped ones
          </button>
        )}
      </section>
    );
  }

  const t = item.ticket;
  const wording = async () => {
    const other = await api<Prepared>(`/assist/conversations/${t.id}?variant=${item.draft.variant + 1}`);
    setItem({ ...other, done: false, open: item.open });
    setText(other.draft.text);
  };
  const skip = () => {
    const s = [...skipped, t.id];
    setSkipped(s);
    setMsg(undefined);
    void load(s);
  };
  const send = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const res = await api<{ applied: boolean; delivery: string; error?: string | null; note: string }>(`/conversations/${t.id}/replies`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'REPLY', body: text, resolve }),
      });
      if (!res.applied) {
        // A guest's reply is not stored, so the conversation stays open: move past it.
        setMsg({ ok: true, text: `Guest mode: nothing was sent or saved. With a staff account: ${res.note}` });
        skip();
        return;
      }
      if (res.delivery === 'FAILED') return setMsg({ ok: false, text: `Not sent: ${res.error}` });
      setMsg({ ok: true, text: res.delivery === 'SENT' ? 'Sent. Here is the next one.' : 'Saved on the record. Here is the next one.' });
      changed();
      void load(skipped);
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  const search = async (e: FormEvent) => {
    e.preventDefault();
    setFound(await api<Found>(`/assist/search?q=${encodeURIComponent(q)}`));
  };
  const unfilled = (text.match(/\[check: [^\]]+\]/g) ?? []).length;

  return (
    <section className="answer-next">
      <header className="answer-head">
        <div>
          <h2>Answer next</h2>
          <p className="sub">
            {item.open} open{skipped.length ? `, ${skipped.length} skipped` : ''}. Oldest first.
          </p>
        </div>
        {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
      </header>

      <div className="answer-grid">
        <div className="answer-left">
          <div className="answer-who">
            <h3>{item.customer ? <a href={href('customer', item.customer.id)}>{item.customer.name ?? item.customer.email}</a> : 'Unknown customer'}</h3>
            <p className="kind">
              {REASON[t.reason] ?? t.reason}, {CHANNEL[t.channel] ?? t.channel}, opened {when(t.openedAt)}
              {t.cause ? `. Cause found: ${t.cause}` : ''}
            </p>
          </div>
          <blockquote className="customer-message">{t.message ?? t.subject ?? 'The helpdesk did not send the message text: open the conversation there.'}</blockquote>

          {item.facts.length > 0 && (
            <dl className="fields compact">
              {item.facts.map((f) => (
                <div key={f.label}>
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          )}

          {item.checks.length > 0 && (
            <>
              <h4>Check before sending</h4>
              <ul className="checklist">
                {item.checks.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </>
          )}
        </div>

        <form className="answer-right" onSubmit={send}>
          <p className="kind">
            Situation: <strong>{item.situation.title}</strong>. Wording {item.draft.variant + 1} of {item.draft.variants}.
          </p>
          <label>
            Reply
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={12} />
          </label>
          {unfilled > 0 && <p className="warn">{unfilled} part{unfilled > 1 ? 's' : ''} marked [check: …]: the records could not fill them.</p>}
          <label className="check">
            <input type="checkbox" checked={resolve} onChange={(e) => setResolve(e.target.checked)} /> Mark the conversation done
          </label>
          <div className="actions">
            <button type="submit" className="primary" disabled={!text.trim() || unfilled > 0}>
              Send and next
            </button>
            <button type="button" onClick={wording}>
              Another wording
            </button>
            <button type="button" onClick={skip}>
              Skip
            </button>
          </div>

          {item.rules.length > 0 && (
            <>
              <h4>Policies for this situation</h4>
              <ul className="plain rules">
                {item.rules.map((r) => (
                  <li key={r.code}>
                    <strong>{r.title}.</strong> {r.body}
                  </li>
                ))}
              </ul>
            </>
          )}
        </form>
      </div>

      <form className="toolbar playbook-search" onSubmit={search} role="search">
        <label>
          Search the playbook
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="refund, damaged, address…" />
        </label>
        <button type="submit">Search</button>
      </form>
      {found && (
        <ul className="plain rules">
          {found.rules.map((r) => (
            <li key={r.code}>
              <strong>{r.title}.</strong> {r.body}
            </li>
          ))}
          {found.templates.map((tp) => (
            <li key={tp.key}>
              <strong>Reply: {tp.title}.</strong>{' '}
              <button type="button" className="small" onClick={() => setText(tp.text)}>
                Use it
              </button>
            </li>
          ))}
          {!found.rules.length && !found.templates.length && <li className="muted">Nothing found.</li>}
        </ul>
      )}
    </section>
  );
}
