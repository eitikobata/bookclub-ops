import { type FormEvent, useState } from 'react';
import { api } from '../api';
import { useConsole } from '../context';
import { when } from '../labels';
import { useApi } from '../useApi';

interface Reply {
  id: string;
  kind: 'REPLY' | 'NOTE';
  body: string;
  resolve: boolean;
  by: string;
  delivery: 'SENT' | 'KEPT' | 'FAILED';
  error: string | null;
  at: string;
}
interface Thread {
  can: boolean;
  outbound: { sends: boolean; why: string };
  items: Reply[];
}

const DELIVERY: Record<Reply['delivery'], string> = { SENT: 'sent to the helpdesk', KEPT: 'kept here', FAILED: 'not sent' };

/** What the team wrote on one conversation, and a box to answer the customer or leave a note. */
export function ConversationReplies({ ticketId }: { ticketId: string }) {
  const { version, changed } = useConsole();
  const { data, error } = useApi<Thread>(`/conversations/${ticketId}/replies`, version);
  const [kind, setKind] = useState<'REPLY' | 'NOTE'>('REPLY');
  const [body, setBody] = useState('');
  const [resolve, setResolve] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="loading">Loading…</p>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const res = await api<{ applied: boolean; delivery: Reply['delivery']; error?: string | null; note: string }>(`/conversations/${ticketId}/replies`, {
        method: 'POST',
        body: JSON.stringify({ kind, body, resolve }),
      });
      if (!res.applied) setMsg({ ok: true, text: `Guest mode: nothing was sent or saved. With a staff account: ${res.note}` });
      else if (res.delivery === 'FAILED') setMsg({ ok: false, text: `Not sent: ${res.error}. It is saved here; try again or answer in the helpdesk.` });
      else setMsg({ ok: true, text: res.delivery === 'SENT' ? 'Sent to the conversation in the helpdesk.' : "Saved on the customer's record." });
      if (res.applied) {
        setBody('');
        setResolve(false);
        changed();
      }
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };

  return (
    <div className="replies">
      {data.items.length > 0 && (
        <ol className="plain reply-list">
          {data.items.map((r) => (
            <li key={r.id} className={r.kind === 'NOTE' ? 'reply-note' : undefined}>
              <span className="kind">
                {r.kind === 'NOTE' ? 'Internal note' : 'Reply'} by {r.by}, {when(r.at)}, {DELIVERY[r.delivery]}
                {r.resolve ? ', marked done' : ''}
                {r.error ? `: ${r.error}` : ''}
              </span>
              <p>{r.body}</p>
            </li>
          ))}
        </ol>
      )}
      {data.can ? (
        <form className="note-form" onSubmit={submit}>
          <p className="muted">{data.outbound.why}</p>
          <div className="segmented" role="group" aria-label="Write">
            <button type="button" aria-pressed={kind === 'REPLY'} onClick={() => setKind('REPLY')}>
              Reply to the customer
            </button>
            <button type="button" aria-pressed={kind === 'NOTE'} onClick={() => setKind('NOTE')}>
              Internal note
            </button>
          </div>
          <label>
            {kind === 'REPLY' ? 'Message' : 'Note for the team'}
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={4} maxLength={5000} required />
          </label>
          <label className="check">
            <input type="checkbox" checked={resolve} onChange={(e) => setResolve(e.target.checked)} /> Mark the conversation done
          </label>
          <div className="actions">
            <button type="submit" className="primary" disabled={!body.trim()}>
              {kind === 'REPLY' ? 'Send reply' : 'Save note'}
            </button>
          </div>
          {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
        </form>
      ) : (
        <p className="muted">Support answers customers.</p>
      )}
    </div>
  );
}
