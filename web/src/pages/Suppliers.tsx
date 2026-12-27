import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { get, keys, send, type Supplier, type SupplierEvent } from '../api';
import { useUser } from '../auth';
import { fmtDateTime, SUPPLIER_STATE_LABEL } from '../format';
import { Dialog, ErrorNote, Loading, SupplierStateBadge, toast } from '../ui';

const EVENT_LABEL: Record<SupplierEvent, string> = { approve: 'Approve', award: 'Mark active', block: 'Block', unblock: 'Unblock' };

/**
 * Supplier master list. The buttons come from the API ("allowedEvents"), which reads them off the same
 * transition table that rejects an illegal change, so the screen cannot offer a move the server refuses.
 */
export function Suppliers() {
  const user = useUser();
  const qc = useQueryClient();
  const [blocking, setBlocking] = useState<Supplier | null>(null);
  const [reason, setReason] = useState('');
  const suppliers = useQuery({ queryKey: keys.suppliers, queryFn: () => get<Supplier[]>('/suppliers') });
  const fire = useMutation({
    mutationFn: (input: { id: string; event: SupplierEvent; reason?: string }) =>
      send<Supplier>('POST', `/suppliers/${input.id}/transitions`, { event: input.event, ...(input.reason ? { reason: input.reason } : {}) }),
    onSuccess: (updated) => {
      toast.ok(`${updated.name} is now ${SUPPLIER_STATE_LABEL[updated.state]}.`);
      setBlocking(null);
      setReason('');
      void qc.invalidateQueries({ queryKey: keys.suppliers });
    },
    onError: toast.error,
  });

  return (
    <>
      <div className="page-head">
        <h1>Suppliers</h1>
      </div>
      <p className="muted">Candidate → Approved (may receive RFQs) → Active (has won business). A manager can block a supplier from any state, and unblocking returns it to the state it had.</p>
      {suppliers.isPending && <Loading />}
      {suppliers.error && <ErrorNote error={suppliers.error} retry={() => void suppliers.refetch()} />}
      {suppliers.data && (
        <div className="card table-card">
          <table className="table">
            <thead>
              <tr>
                <th>Supplier</th>
                <th>State</th>
                <th>Commodities</th>
                <th>Sites and supplier codes</th>
                <th>Changed</th>
                {user.role === 'manager' && <th>Change state</th>}
              </tr>
            </thead>
            <tbody>
              {suppliers.data.map((s) => (
                <tr key={s.id}>
                  <td>
                    {s.name} <span className="muted small">{s.country}</span>
                  </td>
                  <td>
                    <SupplierStateBadge state={s.state} />
                    {s.blockedFrom && <span className="muted small"> was {SUPPLIER_STATE_LABEL[s.blockedFrom].toLowerCase()}</span>}
                  </td>
                  <td>{s.commodities.join(', ')}</td>
                  <td>{s.sites.map((site) => `${site.name}${site.code ? ` (${site.code})` : ''}`).join(', ')}</td>
                  <td>{fmtDateTime(s.updatedAt)}</td>
                  {user.role === 'manager' && (
                    <td>
                      <div className="button-row">
                        {s.allowedEvents.map((event) => (
                          <button
                            key={event}
                            type="button"
                            className={event === 'block' ? 'button button-small button-danger' : 'button button-small'}
                            disabled={fire.isPending}
                            onClick={() => (event === 'block' ? setBlocking(s) : fire.mutate({ id: s.id, event }))}
                          >
                            {EVENT_LABEL[event]}
                          </button>
                        ))}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog
        open={blocking !== null}
        title={`Block ${blocking?.name ?? ''}?`}
        onClose={() => setBlocking(null)}
        footer={
          <button type="button" className="button button-danger" disabled={fire.isPending} onClick={() => blocking && fire.mutate({ id: blocking.id, event: 'block', reason: reason.trim() })}>
            Block supplier
          </button>
        }
      >
        <p>A blocked supplier cannot be added to a bid list and cannot submit quotes or comments. Its users can still sign in and read their own data.</p>
        <label className="form">
          Reason, kept in the audit log
          <textarea rows={3} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
        </label>
      </Dialog>
    </>
  );
}
