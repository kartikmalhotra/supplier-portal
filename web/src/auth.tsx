import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { get, send, setUnauthorizedHandler, tokenStore, type User } from './api';

interface AuthState {
  /** null while signed out. */
  user: User | null;
  /** false until the stored token, if any, has been checked. */
  ready: boolean;
  signIn(email: string, password: string): Promise<User>;
  signOut(): void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);

  const signOut = useCallback(() => {
    // Several requests can be refused at the same moment (after a data reset, say). Only the first one signs out:
    // clearing the cache a second time would throw away the sign-in page's own request while it is in flight.
    if (tokenStore.get() === null) return;
    tokenStore.set(null);
    // Nothing cached for one user may be shown to the next.
    qc.clear();
    setUser(null);
  }, [qc]);

  const signIn = useCallback(
    async (email: string, password: string) => {
      const result = await send<{ token: string; user: User }>('POST', '/auth/login', { email, password });
      tokenStore.set(result.token);
      qc.clear();
      setUser(result.user);
      return result.user;
    },
    [qc],
  );

  useEffect(() => {
    setUnauthorizedHandler(signOut);
    if (!tokenStore.get()) {
      setReady(true);
      return;
    }
    get<User>('/auth/me')
      .then(setUser)
      .catch(() => tokenStore.set(null))
      .finally(() => setReady(true));
  }, [signOut]);

  const value = useMemo(() => ({ user, ready, signIn, signOut }), [user, ready, signIn, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const state = useContext(AuthContext);
  if (!state) throw new Error('useAuth must be used inside AuthProvider');
  return state;
}

/** The signed-in user. Only for components rendered inside the signed-in layout. */
export function useUser(): User {
  const { user } = useAuth();
  if (!user) throw new Error('No signed-in user');
  return user;
}

export function homeOf(user: User): string {
  if (user.role === 'supplier') return '/supplier';
  return user.role === 'manager' ? '/approvals' : '/rfqs';
}
