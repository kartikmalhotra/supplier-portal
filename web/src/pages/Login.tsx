import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { get, keys, type DemoAccounts } from '../api';
import { useAuth } from '../auth';
import { SUPPLIER_STATE_LABEL } from '../format';
import { ErrorNote } from '../ui';

export function Login() {
  const { signIn } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // The list exists only when the API runs in demo mode; otherwise this page is just the form.
  const demo = useQuery({ queryKey: keys.demoAccounts, queryFn: () => get<DemoAccounts>('/auth/demo-accounts') });
  const login = useMutation({ mutationFn: (c: { email: string; password: string }) => signIn(c.email, c.password) });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate({ email, password });
  };

  return (
    <div className="login">
      <div className="card login-card">
        <h1>Supplier Portal</h1>
        <p className="muted">Sourcing workspace for buyers, managers and suppliers.</p>

        {demo.data?.demo && (
          <section aria-label="Demo accounts">
            <h2>Demo accounts</h2>
            <p className="muted small">Pick one to sign in. To test two roles side by side, open a second tab: each tab keeps its own sign-in.</p>
            <ul className="account-list">
              {demo.data.accounts.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    className="account"
                    disabled={login.isPending}
                    onClick={() => login.mutate({ email: a.email, password: demo.data.password ?? '' })}
                  >
                    <span className="account-name">{a.name}</span>
                    <span className="muted small">
                      {a.supplier ? `Supplier · ${a.supplier.name} · ${SUPPLIER_STATE_LABEL[a.supplier.state]}` : a.role === 'manager' ? 'Manager' : 'Buyer'}
                    </span>
                    <span className="muted small">{a.email}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <form onSubmit={submit} className="form">
          <h2>{demo.data?.demo ? 'Or sign in with email' : 'Sign in'}</h2>
          <label>
            Email
            <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            Password
            <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          {login.error && <ErrorNote error={login.error} />}
          <button type="submit" className="button button-primary" disabled={login.isPending}>
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}
