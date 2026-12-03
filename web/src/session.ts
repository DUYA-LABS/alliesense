import { createContext, useContext } from 'react';
import type { User } from './types';

export type Session = { user: User | null; refresh: () => Promise<void> };
export const SessionContext = createContext<Session>({ user: null, refresh: async () => {} });
export const useSession = () => useContext(SessionContext);
