import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { get, keys, send, type Approval, type DemoAccounts } from './api';
import { homeOf, useAuth, useUser } from './auth';
import { fmtDateTime, fmtSpan, SUPPLIER_STATE_LABEL } from './format';
import { useLiveStatus, useLiveUpdates } from './live';
import { Loading, toast, useClock, useNow } from './ui';

export function Layout() {
  const user = useUser();
  useLiveUpdates(true);
  const staff = user.role !== 'supplier';
  const pending = useQuery({
    queryKey: [...keys.approvals, 'pending'],
    queryFn: () => get<Approval[]>('/approvals?status=pending'),
    enabled: staff,
  });
  return (
    <div className="app">
      <header className="topbar">
        <NavLink to="/" className="brand">
          Supplier Portal
        </NavLink>
        <nav className="nav" aria-label="Main">
          {staff ? (
            <>
              <NavLink to="/rfqs">RFQs</NavLink>
              <NavLink to="/approvals">
                Approvals{pending.data && pending.data.length > 0 ? <span className="count">{pending.data.length}</span> : null}
              </NavLink>
              <NavLink to="/suppliers">Suppliers</NavLink>
              {user.role === 'manager' && <NavLink to="/audit">Audit log</NavLink>}
            </>
          ) : (
            <NavLink to="/supplier">Invitations</NavLink>
          )}
        </nav>
        <div className="topbar-right">
          <ClockChip />
          <LiveDot />
          <UserMenu />
        </div>
      </header>
      {user.supplier?.state === 'blocked' && (
        <div className="banner banner-bad" role="alert">
          {user.supplier.name} is blocked. You can read your data, but you cannot submit quotes or comments.
        </div>
      )}
      <main className="main">
        <Suspense fallback={<Loading />}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}

/* ------------------------------------------------------------------ small pieces of the top bar */

function Menu({ label, className, children }: { label: ReactNode; className?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="menu" ref={ref}>
      <button type="button" className={className ?? 'chip'} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {label}
      </button>
      {open && <div className="menu-panel">{children(() => setOpen(false))}</div>}
    </div>
  );
}

function LiveDot() {
  const status = useLiveStatus((s) => s.status);
  const text = status === 'live' ? 'Live updates on' : status === 'offline' ? 'Reconnecting; refreshing every few seconds' : 'Connecting';
  return <span className={`live live-${status}`} title={text} role="status" aria-label={text} />;
}

/** Shows business time. For staff in a test set-up it also moves the simulated clock. */
function ClockChip() {
  const user = useUser();
  const clock = useClock();
  const now = useNow(15_000);
  const qc = useQueryClient();
  const { signOut } = useAuth();
  const refreshAll = () => void qc.invalidateQueries();

  const advance = useMutation({
    mutationFn: (hours: number) => send<{ jobs: { remindersSent: number; rfqsClosed: number; approvalsEscalated: number } }>('POST', '/dev/clock/advance', { hours }),
    onSuccess: (result) => {
      refreshAll();
      const { remindersSent, rfqsClosed, approvalsEscalated } = result.jobs;
      toast.ok(`Clock moved. Reminders sent: ${remindersSent}. RFQs closed: ${rfqsClosed}. Approvals escalated: ${approvalsEscalated}.`);
    },
    onError: toast.error,
  });
  const reset = useMutation({ mutationFn: () => send('POST', '/dev/clock/reset'), onSuccess: refreshAll, onError: toast.error });
  const resetData = useMutation({
    mutationFn: () => send('POST', '/dev/reset'),
    onSuccess: () => {
      // The seeded users were created again, so this session no longer exists on the server.
      signOut();
      toast.ok('Demo data was reset. Sign in again.');
    },
    onError: toast.error,
  });

  const simulated = clock.offsetMs !== 0;
  const label = (
    <>
      <span className="chip-label">{simulated ? 'Simulated time' : 'Time'}</span> {fmtDateTime(now)}
      {simulated && <span className="chip-note"> +{fmtSpan(clock.offsetMs)}</span>}
    </>
  );
  if (user.role === 'supplier' || !clock.simulationEnabled) return <span className={simulated ? 'chip chip-warn' : 'chip'}>{label}</span>;

  const busy = advance.isPending || reset.isPending || resetData.isPending;
  return (
    <Menu label={label} className={simulated ? 'chip chip-warn' : 'chip'}>
      {(close) => (
        <div className="menu-section">
          <p className="menu-title">Move the simulated clock</p>
          <p className="muted small">Deadlines, reminders and escalations run on this clock. Moving it runs the due jobs at once.</p>
          <div className="button-row">
            {[
              ['+1 hour', 1],
              ['+1 day', 24],
              ['+7 days', 168],
              ['+21 days', 504],
            ].map(([text, hours]) => (
              <button key={text} type="button" className="button button-small" disabled={busy} onClick={() => advance.mutate(hours as number)}>
                {text}
              </button>
            ))}
          </div>
          <div className="button-row">
            <button type="button" className="button button-small" disabled={busy || !simulated} onClick={() => reset.mutate()}>
              Back to real time
            </button>
            <button
              type="button"
              className="button button-small button-danger"
              disabled={busy}
              onClick={() => {
                close();
                resetData.mutate();
              }}
            >
              Reset demo data
            </button>
          </div>
        </div>
      )}
    </Menu>
  );
}

function UserMenu() {
  const user = useUser();
  const { signIn, signOut } = useAuth();
  const navigate = useNavigate();
  const demo = useQuery({ queryKey: keys.demoAccounts, queryFn: () => get<DemoAccounts>('/auth/demo-accounts'), staleTime: 300_000 });
  const switchTo = useMutation({
    mutationFn: (email: string) => signIn(email, demo.data?.password ?? ''),
    onSuccess: (next) => void navigate(homeOf(next)),
    onError: toast.error,
  });
  const role = user.supplier ? user.supplier.name : user.role === 'manager' ? 'Manager' : 'Buyer';
  return (
    <Menu
      label={
        <>
          {user.name} <span className="chip-note">{role}</span>
        </>
      }
    >
      {(close) => (
        <>
          {demo.data?.demo && (
            <div className="menu-section">
              <p className="menu-title">Switch account (demo)</p>
              {demo.data.accounts
                .filter((a) => a.id !== user.id)
                .map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className="menu-item"
                    onClick={() => {
                      close();
                      switchTo.mutate(a.email);
                    }}
                  >
                    <span>{a.name}</span>
                    <span className="muted small">{a.supplier ? `${a.supplier.name} (${SUPPLIER_STATE_LABEL[a.supplier.state]})` : a.role === 'manager' ? 'Manager' : 'Buyer'}</span>
                  </button>
                ))}
            </div>
          )}
          <div className="menu-section">
            <button type="button" className="menu-item" onClick={signOut}>
              Sign out
            </button>
          </div>
        </>
      )}
    </Menu>
  );
}
