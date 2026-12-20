import { createContext, useContext } from 'react';
import type { Me } from './api';

/** What every view in the console shares: who is looking, data freshness, and the side panel. */
export interface ConsoleContextValue {
  me: Me;
  /** Bumped after any change, so every view reloads what it shows. */
  version: number;
  changed: () => void;
  openProblem: (id: string) => void;
  openCustomer: (id: string) => void;
}

export const ConsoleContext = createContext<ConsoleContextValue | null>(null);

export function useConsole() {
  const ctx = useContext(ConsoleContext);
  if (!ctx) throw new Error('useConsole outside the console');
  return ctx;
}
