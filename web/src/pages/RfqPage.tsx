import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { get, keys, send, type Approval, type RfqDetail, type Supplier, type ThreadRow } from '../api';
import { useUser } from '../auth';
import { fmtDateTime, fmtInt, fmtSpan } from '../format';
import { Badge, Dialog, Empty, ErrorNote, Loading, RfqStatusBadge, SupplierStateBadge, toast, useClock, useNow } from '../ui';
import { ComparisonGrid } from './ComparisonGrid';

// three.js is fetched only when someone opens the 3D tab, so the pages before it stay light on a slow link.
const PartViewer = lazy(() => import('../viewer/PartViewer'));

type Tab = 'overview' | 'quotes' | 'model';
const TABS: [Tab, string][] = [
  ['overview', 'Bid list and approval'],
  ['quotes', 'Compare quotes'],
  ['model', '3D model and comments'],
];

export function RfqPage() {
  const { id = '' } = useParams();
  const user = useUser();
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab');
  const tab: Tab = requested === 'quotes' || requested === 'model' ? requested : 'overview';
  const rfq = useQuery({ queryKey: keys.rfq(id), queryFn: () => get<RfqDetail>(`/rfqs/${id}`) });

  if (rfq.isPending) return <Loading />;
  if (rfq.error) return <ErrorNote error={rfq.error} retry={() => void rfq.refetch()} />;
  const data = rfq.data;

  return (
    <>
      <p className="crumb">
        <Link to="/rfqs">RFQs</Link> / {data.number}
      </p>
      <div className="page-head">
        <h1>
          {data.number} <RfqStatusBadge status={data.status} />
        </h1>
        <RfqActions rfq={data} />
      </div>
      <Facts rfq={data} />
      <StatusLine rfq={data} />
      <DeadlineJump rfq={data} />

      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? 'tab tab-active' : 'tab'} onClick={() => setParams(key === 'overview' ? {} : { tab: key }, { replace: true })}>
            {label}
            {key === 'quotes' && data.invited > 0 ? <span className="count">{data.quotesReceived}</span> : null}
          </button>
        ))}
      </div>

      {tab === 'overview' && <Overview rfq={data} />}
      {tab === 'quotes' && (data.invited > 0 ? <ComparisonGrid rfqId={data.id} canEdit={user.role === 'buyer'} /> : <Empty>Quotes appear here once the RFQ has been sent.</Empty>)}
      {tab === 'model' && <ModelTab rfq={data} />}
    </>
  );
}

function Facts({ rfq }: { rfq: RfqDetail }) {
  const now = useNow();
  const left = new Date(rfq.deadline).getTime() - now.getTime();
  return (
    <dl className="facts">
      {rfq.lines.map((l) => (
        <div key={l.partId}>
          <dt>Part</dt>
          <dd>
            {l.partNumber} rev {l.revision} · {l.name}
          </dd>
        </div>
      ))}
      <div>
        <dt>Annual quantity</dt>
        <dd>{rfq.lines.map((l) => fmtInt(l.quantity)).join(', ')}</dd>
      </div>
      <div>
        <dt>Currency</dt>
        <dd>{rfq.currency}</dd>
      </div>
      <div>
        <dt>Response deadline</dt>
        <dd>
          {fmtDateTime(rfq.deadline, rfq.timezone)}
          <span className="muted">
            {' '}
            · {fmtDateTime(rfq.deadline)} your time{rfq.status === 'sent' ? ` · ${left > 0 ? `${fmtSpan(left)} left` : 'passed'}` : ''}
          </span>
        </dd>
      </div>
    </dl>
  );
}

function StatusLine({ rfq }: { rfq: RfqDetail }) {
  const pending = rfq.approvals.find((a) => a.status === 'pending');
  const last = rfq.approvals.find((a) => a.type === 'bid_list' && a.status !== 'pending');
  let text: string;
  switch (rfq.status) {
    case 'draft':
      text = last?.status === 'rejected' ? `The bid list was rejected${last.comment ? `: "${last.comment}"` : ''}. Change it and request approval again.` : 'Draft. The bid list needs a manager’s approval before the RFQ can be sent.';
      break;
    case 'pending_approval':
      text = `Waiting for a manager to approve the bid list. Due ${fmtDateTime(pending?.dueAt)}.${pending?.escalatedAt ? ` Escalated ${fmtDateTime(pending.escalatedAt)}.` : ''}`;
      break;
    case 'approved':
      text = `Bid list approved ${fmtDateTime(last?.decidedAt)}. Ready to send.`;
      break;
    case 'sent':
      text = `Sent ${fmtDateTime(rfq.sentAt)} to ${rfq.invited} supplier${rfq.invited === 1 ? '' : 's'}. It closes by itself at the deadline.${rfq.reminderSentAt ? ` Reminder sent ${fmtDateTime(rfq.reminderSentAt)}.` : ''}`;
      break;
    case 'closed':
      text = `Closed ${fmtDateTime(rfq.closedAt)} ${rfq.closedBy === 'deadline' ? 'at the deadline' : 'by the buyer'}. No more quotes are accepted.`;
      break;
    default:
      text = rfq.award ? `Award ${rfq.award.status.replace('_', ' ')}: ${rfq.award.allocations.map((a) => `${a.supplierName} ${a.sharePct} %`).join(', ')}.` : '';
  }
  return <p className="status-line">{text}</p>;
}

/**
 * Test aid, shown only where the simulated clock is switched on: jump straight to the two moments
 * the deadline job acts on, instead of adding hours until they are reached.
 */
function DeadlineJump({ rfq }: { rfq: RfqDetail }) {
  const qc = useQueryClient();
  const clock = useClock();
  const jump = useMutation({
    mutationFn: (to: Date) => send<{ jobs: { remindersSent: number; rfqsClosed: number } }>('POST', '/dev/clock/advance', { to: to.toISOString() }),
    onSuccess: (result) => {
      void qc.invalidateQueries();
      toast.ok(`Clock moved. Reminders sent: ${result.jobs.remindersSent}. RFQs closed: ${result.jobs.rfqsClosed}.`);
    },
    onError: toast.error,
  });
  if (!clock.simulationEnabled || rfq.status !== 'sent') return null;
  const deadline = new Date(rfq.deadline).getTime();
  const now = clock.now().getTime();
  return (
    <p className="muted small test-aid">
      Simulated clock:{' '}
      <button type="button" className="link" disabled={jump.isPending || now >= deadline - 23 * 3_600_000} onClick={() => jump.mutate(new Date(deadline - 23 * 3_600_000))}>
        jump to 23 hours before the deadline
      </button>{' '}
      (the reminder goes out) ·{' '}
      <button type="button" className="link" disabled={jump.isPending} onClick={() => jump.mutate(new Date(deadline + 60_000))}>
        jump to 1 minute after the deadline
      </button>{' '}
      (the RFQ closes)
    </p>
  );
}

/* ------------------------------------------------------------------ what the viewer may do next */

function RfqActions({ rfq }: { rfq: RfqDetail }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState<'send' | 'close' | 'reject' | null>(null);
  const [comment, setComment] = useState('');
  const can = (event: RfqDetail['allowedEvents'][number]) => rfq.allowedEvents.includes(event);
  const pending = rfq.approvals.find((a) => a.status === 'pending' && a.type === 'bid_list');

  const done = (message: string) => () => {
    setConfirming(null);
    toast.ok(message);
    void qc.invalidateQueries({ queryKey: keys.rfq(rfq.id) });
    void qc.invalidateQueries({ queryKey: keys.rfqs });
    void qc.invalidateQueries({ queryKey: keys.approvals });
  };
  const act = useMutation({
    mutationFn: (step: 'submit' | 'revise' | 'send' | 'close') => send<RfqDetail>('POST', `/rfqs/${rfq.id}/${step}`),
    onSuccess: (updated, step) => {
      qc.setQueryData(keys.rfq(rfq.id), updated);
      done({ submit: 'Approval requested.', revise: 'Back in draft.', send: `Sent to ${updated.invited} suppliers.`, close: 'RFQ closed.' }[step])();
    },
    onError: toast.error,
  });
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') => send('POST', `/approvals/${pending?.id}/decision`, { decision, ...(comment.trim() ? { comment: comment.trim() } : {}) }),
    onSuccess: (_r, decision) => done(decision === 'approve' ? 'Bid list approved.' : 'Bid list rejected.')(),
    onError: toast.error,
  });
  const busy = act.isPending || decide.isPending;

  return (
    <div className="button-row">
      {can('revise') && (
        <button type="button" className="button" disabled={busy} onClick={() => act.mutate('revise')}>
          Back to draft
        </button>
      )}
      {can('submit') && (
        <button type="button" className="button button-primary" disabled={busy || rfq.bidList.length === 0} onClick={() => act.mutate('submit')}>
          Request approval
        </button>
      )}
      {can('reject') && pending && (
        <button type="button" className="button" disabled={busy} onClick={() => setConfirming('reject')}>
          Reject
        </button>
      )}
      {can('approve') && pending && (
        <button type="button" className="button button-primary" disabled={busy} onClick={() => decide.mutate('approve')}>
          Approve bid list
        </button>
      )}
      {can('send') && (
        <button type="button" className="button button-primary" disabled={busy} onClick={() => setConfirming('send')}>
          Send RFQ
        </button>
      )}
      {can('close') && (
        <button type="button" className="button" disabled={busy} onClick={() => setConfirming('close')}>
          Close now
        </button>
      )}

      <Dialog
        open={confirming === 'send'}
        title={`Send ${rfq.number}?`}
        onClose={() => setConfirming(null)}
        footer={
          <>
            <button type="button" className="button" onClick={() => setConfirming(null)}>
              Cancel
            </button>
            <button type="button" className="button button-primary" disabled={busy} onClick={() => act.mutate('send')}>
              Send to {rfq.bidList.length} supplier{rfq.bidList.length === 1 ? '' : 's'}
            </button>
          </>
        }
      >
        <p>These suppliers are invited and can see the part and its 3D model:</p>
        <ul>
          {rfq.bidList.map((b) => (
            <li key={b.supplierId}>{b.name}</li>
          ))}
        </ul>
        <p>They can submit quotes until {fmtDateTime(rfq.deadline, rfq.timezone)}. Sending cannot be undone.</p>
      </Dialog>

      <Dialog
        open={confirming === 'close'}
        title={`Close ${rfq.number} now?`}
        onClose={() => setConfirming(null)}
        footer={
          <>
            <button type="button" className="button" onClick={() => setConfirming(null)}>
              Cancel
            </button>
            <button type="button" className="button button-danger" disabled={busy} onClick={() => act.mutate('close')}>
              Close RFQ
            </button>
          </>
        }
      >
        <p>Suppliers will not be able to submit or revise quotes any more. This cannot be undone.</p>
      </Dialog>

      <Dialog
        open={confirming === 'reject'}
        title="Reject the bid list"
        onClose={() => setConfirming(null)}
        footer={
          <>
            <button type="button" className="button" onClick={() => setConfirming(null)}>
              Cancel
            </button>
            <button type="button" className="button button-danger" disabled={busy} onClick={() => decide.mutate('reject')}>
              Reject
            </button>
          </>
        }
      >
        <label className="form">
          Reason, shown to the buyer
          <textarea rows={3} value={comment} maxLength={1000} onChange={(e) => setComment(e.target.value)} />
        </label>
      </Dialog>
    </div>
  );
}

/* ------------------------------------------------------------------ tabs */

function Overview({ rfq }: { rfq: RfqDetail }) {
  const user = useUser();
  const [editing, setEditing] = useState(false);
  return (
    <div className="columns">
      <section className="card">
        <div className="card-head">
          <h2>Bid list</h2>
          {user.role === 'buyer' && rfq.status === 'draft' && (
            <button type="button" className="button button-small" onClick={() => setEditing(true)}>
              Change bid list
            </button>
          )}
        </div>
        {rfq.bidList.length === 0 ? (
          <Empty>No suppliers on the bid list yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Supplier</th>
                <th>State</th>
                <th>Invited</th>
                <th>Quote</th>
              </tr>
            </thead>
            <tbody>
              {rfq.bidList.map((b) => (
                <tr key={b.supplierId}>
                  <td>
                    {b.name} <span className="muted small">{b.country}</span>
                  </td>
                  <td>
                    <SupplierStateBadge state={b.state} />
                    {!b.eligible && <span className="muted small"> cannot receive RFQs</span>}
                  </td>
                  <td>{b.invitedAt ? fmtDateTime(b.invitedAt) : <span className="muted">Not sent yet</span>}</td>
                  <td>{b.latestVersion > 0 ? `Version ${b.latestVersion}` : <span className="muted">None</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>Approval</h2>
        </div>
        {rfq.approvals.length === 0 ? <Empty>Approval has not been requested.</Empty> : <ul className="plain-list">{rfq.approvals.map((a) => <ApprovalItem key={a.id} approval={a} />)}</ul>}
      </section>
      {editing && <BidListDialog rfq={rfq} onClose={() => setEditing(false)} />}
    </div>
  );
}

export function ApprovalItem({ approval }: { approval: Approval }) {
  const tone = approval.status === 'approved' ? 'good' : approval.status === 'rejected' ? 'bad' : approval.status === 'pending' ? 'warn' : 'neutral';
  return (
    <li className="approval">
      <div>
        <Badge tone={tone}>{approval.status.charAt(0).toUpperCase() + approval.status.slice(1)}</Badge> <strong>{approval.type === 'bid_list' ? 'Bid list' : 'Award'}</strong>
        {approval.escalatedAt && <Badge tone="bad">Escalated {fmtDateTime(approval.escalatedAt)}</Badge>}
        {approval.overdue && !approval.escalatedAt && <Badge tone="bad">Overdue</Badge>}
      </div>
      <div className="muted small">
        Requested {fmtDateTime(approval.requestedAt)}
        {approval.status === 'pending' ? ` · due ${fmtDateTime(approval.dueAt)}` : approval.decidedAt ? ` · decided ${fmtDateTime(approval.decidedAt)}` : ''}
      </div>
      {approval.snapshot.suppliers && <div className="small">{approval.snapshot.suppliers.map((s) => `${s.name} (${s.state})`).join(', ')}</div>}
      {approval.snapshot.allocations && <div className="small">{approval.snapshot.allocations.map((a) => `${a.name} ${a.sharePct} %`).join(', ')}</div>}
      {approval.comment && <div className="small">“{approval.comment}”</div>}
    </li>
  );
}

function BidListDialog({ rfq, onClose }: { rfq: RfqDetail; onClose(): void }) {
  const qc = useQueryClient();
  const suppliers = useQuery({ queryKey: keys.suppliers, queryFn: () => get<Supplier[]>('/suppliers') });
  const [picked, setPicked] = useState(() => new Set(rfq.bidList.map((b) => b.supplierId)));
  const save = useMutation({
    mutationFn: () => send<RfqDetail>('PUT', `/rfqs/${rfq.id}/bid-list`, { supplierIds: [...picked] }),
    onSuccess: (updated) => {
      qc.setQueryData(keys.rfq(rfq.id), updated);
      void qc.invalidateQueries({ queryKey: keys.rfqs });
      onClose();
    },
  });
  const toggle = (id: string) =>
    setPicked((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <Dialog
      open
      title="Change bid list"
      onClose={onClose}
      footer={
        <button type="button" className="button button-primary" disabled={save.isPending} onClick={() => save.mutate()}>
          Save bid list
        </button>
      }
    >
      {suppliers.isPending && <Loading />}
      <ul className="check-list">
        {suppliers.data?.map((s) => (
          <li key={s.id}>
            <label className={s.bidListEligible ? 'check' : 'check check-disabled'}>
              <input type="checkbox" checked={picked.has(s.id)} disabled={!s.bidListEligible && !picked.has(s.id)} onChange={() => toggle(s.id)} />
              <span>{s.name}</span>
              <SupplierStateBadge state={s.state} />
            </label>
          </li>
        ))}
      </ul>
      {save.error && <ErrorNote error={save.error} />}
    </Dialog>
  );
}

/** The buyer sees one comment thread per invited supplier and switches between them. Pins of one thread never show in another. */
function ModelTab({ rfq }: { rfq: RfqDetail }) {
  const user = useUser();
  const threads = useQuery({ queryKey: keys.threads(rfq.id), queryFn: () => get<ThreadRow[]>(`/rfqs/${rfq.id}/threads`) });
  const [chosen, setChosen] = useState<string | null>(null);
  const line = rfq.lines[0];
  if (!line) return <Empty>This RFQ has no part.</Empty>;
  const active = threads.data?.find((t) => t.supplierId === chosen) ?? threads.data?.[0] ?? null;

  return (
    <>
      {threads.data && threads.data.length > 0 ? (
        <div className="thread-tabs" role="tablist" aria-label="Comment thread">
          <span className="muted small">Comments with</span>
          {threads.data.map((t) => (
            <button key={t.supplierId} type="button" role="tab" aria-selected={active?.supplierId === t.supplierId} className={active?.supplierId === t.supplierId ? 'pill pill-active' : 'pill'} onClick={() => setChosen(t.supplierId)}>
              {t.supplierName}
              <span className="count">{t.comments}</span>
            </button>
          ))}
        </div>
      ) : (
        <p className="muted small">Comment threads open, one per supplier, when the RFQ is sent.</p>
      )}
      <Suspense fallback={<Loading label="Loading the 3D viewer" />}>
        {/* No key on purpose: switching thread swaps the pins and comments, and the loaded model stays. */}
        <PartViewer
          partId={line.partId}
          rfqId={rfq.id}
          threadId={active?.supplierId ?? null}
          threadLabel={active?.supplierName ?? ''}
          canComment={user.role === 'buyer' || user.role === 'manager'}
        />
      </Suspense>
    </>
  );
}
