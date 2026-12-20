import { type ReactNode, useEffect, useRef } from 'react';

/**
 * A side sheet for one record (a problem, a customer). The list behind it stays in place, so
 * someone working a queue never loses their spot. Escape or the close button dismisses it.
 */
export function Panel({ title, onClose, onBack, children }: { title: string; onClose: () => void; onBack?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, [onClose]);

  return (
    <>
      <div className="panel-shade" onClick={onClose} aria-hidden="true" />
      <aside className="panel" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <div className="panel-bar">
          {onBack ? (
            <button type="button" className="quiet" onClick={onBack}>
              Back
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="quiet" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="panel-body">{children}</div>
      </aside>
    </>
  );
}
