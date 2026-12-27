import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { get, keys, send, type Part, type RfqDetail, type RfqSummary, type Supplier } from '../api';
import { useUser } from '../auth';
import { fmtDateTime, fmtInt, fmtSpan, SUPPLIER_STATE_LABEL } from '../format';
import { Dialog, Empty, ErrorNote, Loading, RfqStatusBadge, SupplierStateBadge, useNow } from '../ui';

export function RfqList() {
  const user = useUser();
  const navigate = useNavigate();
  const now = useNow();
  const [creating, setCreating] = useState(false);
  const rfqs = useQuery({ queryKey: keys.rfqs, queryFn: () => get<RfqSummary[]>('/rfqs') });

  return (
    <>
      <div className="page-head">
        <h1>RFQs</h1>
        {user.role === 'buyer' && (
          <button type="button" className="button button-primary" onClick={() => setCreating(true)}>
            New RFQ
          </button>
        )}
      </div>

      {rfqs.isPending && <Loading />}
      {rfqs.error && <ErrorNote error={rfqs.error} retry={() => void rfqs.refetch()} />}
      {rfqs.data?.length === 0 && <Empty>No RFQs yet.</Empty>}
      {rfqs.data && rfqs.data.length > 0 && (
        <div className="card table-card">
          <table className="table table-rows">
            <thead>
              <tr>
                <th>Number</th>
                <th>Part</th>
                <th>Status</th>
                <th>Response deadline</th>
                <th className="num">Quotes</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {rfqs.data.map((rfq) => {
                const left = new Date(rfq.deadline).getTime() - now.getTime();
                return (
                  <tr key={rfq.id} onClick={() => void navigate(`/rfqs/${rfq.id}`)}>
                    <td>
                      <Link to={`/rfqs/${rfq.id}`} onClick={(e) => e.stopPropagation()}>
                        {rfq.number}
                      </Link>
                    </td>
                    <td>
                      {rfq.lines.map((l) => l.partNumber).join(', ')} <span className="muted">{rfq.title}</span>
                    </td>
                    <td>
                      <RfqStatusBadge status={rfq.status} />
                    </td>
                    <td>
                      {fmtDateTime(rfq.deadline)}
                      {rfq.status === 'sent' && <span className="muted"> · {left > 0 ? `${fmtSpan(left)} left` : 'passed'}</span>}
                    </td>
                    <td className="num">{rfq.invited > 0 ? `${rfq.quotesReceived} of ${rfq.invited}` : `${rfq.bidListCount} on bid list`}</td>
                    <td>{fmtDateTime(rfq.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {creating && <NewRfqDialog onClose={() => setCreating(false)} onCreated={(rfq) => void navigate(`/rfqs/${rfq.id}`)} />}
    </>
  );
}

/**
 * The dialog opens already valid: the part is chosen and every supplier that may receive an RFQ is
 * ticked. That is what makes "create and request approval" a single click after "New RFQ".
 */
function NewRfqDialog({ onClose, onCreated }: { onClose(): void; onCreated(rfq: RfqDetail): void }) {
  const qc = useQueryClient();
  const parts = useQuery({ queryKey: keys.parts, queryFn: () => get<Part[]>('/parts') });
  const suppliers = useQuery({ queryKey: keys.suppliers, queryFn: () => get<Supplier[]>('/suppliers') });
  const [partId, setPartId] = useState<string | null>(null);
  const [currency, setCurrency] = useState('EUR');
  const [quantity, setQuantity] = useState('');
  // null means "not touched": every eligible supplier is selected.
  const [picked, setPicked] = useState<Set<string> | null>(null);

  const part = parts.data?.find((p) => p.id === partId) ?? parts.data?.[0];
  const selected = picked ?? new Set((suppliers.data ?? []).filter((s) => s.bidListEligible).map((s) => s.id));
  const qty = quantity.trim() === '' ? (part?.annualVolume ?? 1) : Number(quantity);
  const qtyValid = Number.isInteger(qty) && qty > 0;

  const create = useMutation({
    mutationFn: (submit: boolean) =>
      send<RfqDetail>('POST', '/rfqs', { partId: part?.id, currency, quantity: qty, supplierIds: [...selected], submit }),
    onSuccess: (rfq) => {
      void qc.invalidateQueries({ queryKey: keys.rfqs });
      void qc.invalidateQueries({ queryKey: keys.approvals });
      qc.setQueryData(keys.rfq(rfq.id), rfq);
      onCreated(rfq);
    },
  });

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const ready = Boolean(part) && qtyValid && !create.isPending;

  return (
    <Dialog
      open
      wide
      title="New RFQ"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="button" disabled={!ready} onClick={() => create.mutate(false)}>
            Save as draft
          </button>
          <button type="button" className="button button-primary" disabled={!ready || selected.size === 0} onClick={() => create.mutate(true)}>
            Create and request approval
          </button>
        </>
      }
    >
      {(parts.isPending || suppliers.isPending) && <Loading />}
      {parts.error && <ErrorNote error={parts.error} />}
      {suppliers.error && <ErrorNote error={suppliers.error} />}
      {part && suppliers.data && (
        <div className="form">
          <div className="form-row">
            <label>
              Part from PLM
              <select value={part.id} onChange={(e) => setPartId(e.target.value)}>
                {parts.data?.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.partNumber} rev {p.revision} · {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Annual quantity
              <input inputMode="numeric" value={quantity} placeholder={fmtInt(part.annualVolume)} onChange={(e) => setQuantity(e.target.value)} aria-invalid={!qtyValid} />
            </label>
            <label>
              Currency
              <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                {['EUR', 'USD', 'JPY', 'CNY'].map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
          </div>
          <p className="muted small">
            {part.material} · {part.commodity}. Suppliers get 21 days to respond; the deadline is fixed when the RFQ is created.
          </p>

          <fieldset>
            <legend>Bid list ({selected.size} selected)</legend>
            <p className="muted small">Only Approved and Active suppliers can receive an RFQ. A manager approves the list before it is sent.</p>
            <ul className="check-list">
              {suppliers.data.map((s) => (
                <li key={s.id}>
                  <label className={s.bidListEligible ? 'check' : 'check check-disabled'}>
                    <input type="checkbox" checked={selected.has(s.id)} disabled={!s.bidListEligible} onChange={() => toggle(s.id)} />
                    <span>{s.name}</span>
                    <span className="muted small">{s.country}</span>
                    <SupplierStateBadge state={s.state} />
                    {!s.bidListEligible && <span className="muted small">{SUPPLIER_STATE_LABEL[s.state]} suppliers cannot be invited</span>}
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
          {create.error && <ErrorNote error={create.error} />}
        </div>
      )}
    </Dialog>
  );
}
