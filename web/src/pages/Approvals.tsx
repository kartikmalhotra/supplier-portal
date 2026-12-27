import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { get, keys, send, type Approval } from '../api';
import { useUser } from '../auth';
import { Dialog, Empty, ErrorNote, Loading, toast } from '../ui';
import { ApprovalItem } from './RfqPage';

/** The manager's inbox. Approving a bid list is one click here; a buyer sees the same list read-only. */
export function Approvals() {
  const user = useUser();
  const qc = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [rejecting, setRejecting] = useState<Approval | null>(null);
  const [comment, setComment] = useState('');
  const approvals = useQuery({
    queryKey: [...keys.approvals, showAll ? 'all' : 'pending'],
    queryFn: () => get<Approval[]>(showAll ? '/approvals' : '/approvals?status=pending'),
  });
  const decide = useMutation({
    mutationFn: (input: { id: string; decision: 'approve' | 'reject'; comment?: string }) =>
      send('POST', `/approvals/${input.id}/decision`, { decision: input.decision, ...(input.comment ? { comment: input.comment } : {}) }),
    onSuccess: (_r, input) => {
      toast.ok(input.decision === 'approve' ? 'Approved.' : 'Rejected.');
      setRejecting(null);
      setComment('');
      void qc.invalidateQueries({ queryKey: keys.approvals });
      void qc.invalidateQueries({ queryKey: keys.rfqs });
      void qc.invalidateQueries({ queryKey: ['rfq'] });
    },
    onError: toast.error,
  });

  return (
    <>
      <div className="page-head">
        <h1>Approvals</h1>
        <label className="check">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Show decided as well
        </label>
      </div>
      {approvals.isPending && <Loading />}
      {approvals.error && <ErrorNote error={approvals.error} retry={() => void approvals.refetch()} />}
      {approvals.data?.length === 0 && <Empty>{showAll ? 'No approval requests yet.' : 'Nothing is waiting for approval.'}</Empty>}
      <ul className="plain-list stack">
        {approvals.data?.map((a) => (
          <li key={a.id} className="card approval-card">
            <div>
              <Link to={`/rfqs/${a.rfqId}`} className="strong">
                {a.rfq?.number ?? a.snapshot.rfqNumber}
              </Link>{' '}
              <span className="muted">{a.rfq?.title}</span>
              <ul className="plain-list">
                <ApprovalItem approval={a} />
              </ul>
            </div>
            {user.role === 'manager' && a.status === 'pending' && (
              <div className="button-row">
                <button type="button" className="button" disabled={decide.isPending} onClick={() => setRejecting(a)}>
                  Reject
                </button>
                <button type="button" className="button button-primary" disabled={decide.isPending} onClick={() => decide.mutate({ id: a.id, decision: 'approve' })}>
                  Approve
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>

      <Dialog
        open={rejecting !== null}
        title="Reject the request"
        onClose={() => setRejecting(null)}
        footer={
          <button type="button" className="button button-danger" disabled={decide.isPending} onClick={() => rejecting && decide.mutate({ id: rejecting.id, decision: 'reject', comment: comment.trim() })}>
            Reject
          </button>
        }
      >
        <label className="form">
          Reason, shown to the buyer
          <textarea rows={3} value={comment} maxLength={1000} onChange={(e) => setComment(e.target.value)} />
        </label>
      </Dialog>
    </>
  );
}
