import { useEffect, useState } from 'react';
import { api } from './api';

/** Loads a path and reloads when it (or `version`) changes. `path: null` waits. */
export function useApi<T>(path: string | null, version = 0) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  useEffect(() => {
    if (!path) return;
    let live = true;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    api<T>(path)
      .then((data) => live && setState({ data, loading: false }))
      .catch((e: Error) => live && setState({ error: e.message, loading: false }));
    return () => {
      live = false;
    };
  }, [path, version]);
  return state;
}
