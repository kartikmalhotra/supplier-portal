import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import { get, keys, messageOf, type ClockInfo, type RfqStatus, type SupplierState } from './api';
import { RFQ_STATUS_LABEL, SUPPLIER_STATE_LABEL } from './format';

/* ------------------------------------------------------------------ badges */

type Tone = 'neutral' | 'info' | 'good' | 'warn' | 'bad';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

const RFQ_TONE: Record<RfqStatus, Tone> = {
  draft: 'neutral',
  pending_approval: 'warn',
  approved: 'info',
  sent: 'good',
  closed: 'neutral',
  award_pending: 'warn',
  awarded: 'good',
};

export function RfqStatusBadge({ status }: { status: RfqStatus }) {
  return <Badge tone={RFQ_TONE[status]}>{RFQ_STATUS_LABEL[status]}</Badge>;
}

const SUPPLIER_TONE: Record<SupplierState, Tone> = { candidate: 'neutral', approved: 'info', active: 'good', blocked: 'bad' };

export function SupplierStateBadge({ state }: { state: SupplierState | null }) {
  if (!state) return <Badge>Unknown</Badge>;
  return <Badge tone={SUPPLIER_TONE[state]}>{SUPPLIER_STATE_LABEL[state]}</Badge>;
}

/* ------------------------------------------------------------------ dialog */

interface DialogProps {
  open: boolean;
  title: string;
  onClose(): void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}

/** A native modal dialog: the browser provides the focus trap, Esc to close, and the backdrop. */
export function Dialog({ open, title, onClose, children, footer, wide }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog dialog-wide' : 'dialog'}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {open && (
        <>
          <header className="dialog-head">
            <h2>{title}</h2>
            <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
              ×
            </button>
          </header>
          <div className="dialog-body">{children}</div>
          {footer && <footer className="dialog-foot">{footer}</footer>}
        </>
      )}
    </dialog>
  );
}

/* ------------------------------------------------------------------ states */

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <p className="muted pad" role="status">
      {label}…
    </p>
  );
}

export function ErrorNote({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="note note-bad" role="alert">
      <span>{messageOf(error)}</span>
      {retry && (
        <button type="button" className="button button-small" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

/* ------------------------------------------------------------------ toasts */

interface Toast {
  id: number;
  tone: 'good' | 'bad';
  text: string;
}

let nextToastId = 1;

export const useToasts = create<{ toasts: Toast[]; push(tone: Toast['tone'], text: string): void; dismiss(id: number): void }>((set) => ({
  toasts: [],
  push: (tone, text) => {
    const id = nextToastId++;
    set((s) => ({ toasts: [...s.toasts, { id, tone, text }] }));
    window.setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === 'bad' ? 9_000 : 4_000);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export const toast = {
  ok: (text: string) => useToasts.getState().push('good', text),
  error: (err: unknown) => useToasts.getState().push('bad', messageOf(err)),
};

export function Toasts() {
  const { toasts, dismiss } = useToasts();
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.tone}`} role={t.tone === 'bad' ? 'alert' : 'status'}>
          <span>{t.text}</span>
          <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ business clock */

/**
 * Deadlines are judged on the server's business clock, which a tester can move forward.
 * The browser only needs the offset to show the same time and the same countdown.
 */
export function useClock(): { offsetMs: number; simulationEnabled: boolean; now(): Date } {
  const q = useQuery({ queryKey: keys.clock, queryFn: () => get<ClockInfo>('/clock'), staleTime: 60_000 });
  const offsetMs = q.data?.offsetMs ?? 0;
  return { offsetMs, simulationEnabled: q.data?.simulationEnabled ?? false, now: () => new Date(Date.now() + offsetMs) };
}

/** Business time, refreshed every `everyMs` so countdowns move without a request. */
export function useNow(everyMs = 30_000): Date {
  const { offsetMs } = useClock();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), everyMs);
    return () => window.clearInterval(id);
  }, [everyMs]);
  void tick;
  return new Date(Date.now() + offsetMs);
}
