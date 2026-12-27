import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import {
  downloadFile,
  get,
  keys,
  MONEY_FIELDS,
  send,
  type Comparison,
  type ComparisonColumn,
  type MoneyField,
  type ReviewTarget,
  type StaffField,
  type StaffQuote,
} from '../api';
import { FIELD_LABEL, fmtDateTime, fmtNumber } from '../format';
import { useLiveStatus } from '../live';
import { Badge, Dialog, Empty, ErrorNote, Loading, toast } from '../ui';

/**
 * Side-by-side quotes, one column per invited supplier.
 *
 * A figure the document service was unsure about is highlighted with its reason. The buyer clicks
 * the cell and corrects it, accepts it as read, or undoes an earlier decision, without leaving the
 * grid. The value that was read is never replaced: the correction is stored next to it and both are
 * shown. A quote can be confirmed once no figure is left undecided.
 */
type ReviewAction = 'correct' | 'accept' | 'clear';

interface ReviewRequest {
  versionId: string;
  target: ReviewTarget;
  action: ReviewAction;
  value?: number | string;
  note?: string;
}

const inMotion = (q: StaffQuote | null): boolean => q?.status === 'queued' || q?.status === 'processing';

export function ComparisonGrid({ rfqId, canEdit }: { rfqId: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const live = useLiveStatus((s) => s.status);
  const comparison = useQuery({
    queryKey: keys.comparison(rfqId),
    queryFn: () => get<Comparison>(`/rfqs/${rfqId}/comparison`),
    // The socket normally says when a quote changed. Without it, ask again while something is being read.
    refetchInterval: (query) => (live !== 'live' && query.state.data?.suppliers.some((s) => inMotion(s.newer) || inMotion(s.current)) ? 3_000 : false),
  });
  /** `${versionId}|currency` or `${versionId}|${partNumber}|${field}` of the cell being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [history, setHistory] = useState<ComparisonColumn | null>(null);

  // The API answers a decision with the whole updated quote, so the grid is patched in place: no reload, no flicker.
  const putVersion = (updated: StaffQuote) =>
    qc.setQueryData<Comparison>(keys.comparison(rfqId), (old) =>
      old ? { ...old, suppliers: old.suppliers.map((s) => (s.current?.id === updated.id ? { ...s, current: updated } : s)) } : old,
    );

  const review = useMutation({
    mutationFn: ({ versionId, ...body }: ReviewRequest) => send<StaffQuote>('PATCH', `/quote-versions/${versionId}/review`, body),
    onSuccess: (updated) => {
      putVersion(updated);
      setEditing(null);
    },
    onError: (err) => {
      toast.error(err);
      void comparison.refetch();
    },
  });
  const confirm = useMutation({
    mutationFn: (versionId: string) => send<StaffQuote>('POST', `/quote-versions/${versionId}/confirm`),
    onSuccess: (updated) => {
      putVersion(updated);
      toast.ok('Quote confirmed.');
    },
    onError: (err) => {
      toast.error(err);
      void comparison.refetch();
    },
  });

  if (comparison.isPending) return <Loading />;
  if (comparison.error) return <ErrorNote error={comparison.error} retry={() => void comparison.refetch()} />;
  const { rfq, suppliers } = comparison.data;
  if (suppliers.length === 0) return <Empty>Quotes appear here once the RFQ has been sent.</Empty>;

  const locked = rfq.status === 'award_pending' || rfq.status === 'awarded';
  const editable = (q: StaffQuote | null): q is StaffQuote => canEdit && !locked && q !== null && !q.confirmed;
  const lowest = lowestTotals(comparison.data);
  const open = suppliers.reduce((n, s) => n + (s.current?.openFlags ?? 0), 0);

  const cellProps = (q: StaffQuote | null, id: string, target: ReviewTarget) => ({
    editable: editable(q),
    editing: editing === id,
    busy: review.isPending && editing === id,
    onEdit: () => setEditing(id),
    onCancel: () => setEditing(null),
    onDecide: (action: ReviewAction, value?: number | string, note?: string) => {
      if (q) review.mutate({ versionId: q.id, target, action, ...(value === undefined ? {} : { value }), ...(note ? { note } : {}) });
    },
  });

  return (
    <>
      <p className="grid-summary" role="status">
        {open > 0 ? (
          <>
            <Badge tone="warn">{open} to review</Badge> Highlighted figures were missing, inconsistent or uncertain when the workbook was read.
            {canEdit ? ' Click a figure to correct it or accept it as read.' : ' A buyer corrects or accepts them.'}
          </>
        ) : (
          'No figure is waiting for a decision.'
        )}
      </p>
      <div className="grid-scroll">
        <table className="grid">
          <thead>
            <tr>
              <th scope="col" className="grid-label">
                Figure <span className="muted">({rfq.currency})</span>
              </th>
              {suppliers.map((s) => (
                <th key={s.supplierId} scope="col">
                  <ColumnHead column={s} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row" className="grid-label">
                Currency
              </th>
              {suppliers.map((s) => (
                <td key={s.supplierId}>
                  {s.current?.currency ? (
                    <Cell
                      field={s.current.currency}
                      kind="currency"
                      label={`Currency, ${s.supplierName}`}
                      {...cellProps(s.current, `${s.current.id}|currency`, { kind: 'currency' })}
                    />
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              ))}
            </tr>
            {rfq.lines.map((line) => (
              <LineRows
                key={line.partNumber}
                line={line}
                showPart={rfq.lines.length > 1}
                suppliers={suppliers}
                lowest={lowest.get(line.partNumber) ?? null}
                cellProps={cellProps}
              />
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" className="grid-label">
                Notes from reading
              </th>
              {suppliers.map((s) => (
                <td key={s.supplierId} className="small">
                  {s.current?.extraction?.documentFlags.map((f) => <p key={f.code + f.message}>{f.message}</p>)}
                  {s.current?.extraction && s.current.extraction.unmappedColumns.length > 0 && (
                    <p className="muted">Columns not used: {s.current.extraction.unmappedColumns.join(', ')}</p>
                  )}
                </td>
              ))}
            </tr>
            <tr>
              <th scope="row" className="grid-label">
                Decision
              </th>
              {suppliers.map((s) => (
                <td key={s.supplierId}>
                  <div className="button-row">
                    {s.current && canEdit && !s.current.confirmed && (
                      <button
                        type="button"
                        className="button button-small button-primary"
                        disabled={s.current.openFlags > 0 || locked || confirm.isPending}
                        title={s.current.openFlags > 0 ? 'Decide the highlighted figures first' : undefined}
                        onClick={() => s.current && confirm.mutate(s.current.id)}
                      >
                        Confirm quote
                      </button>
                    )}
                    {s.versions > 0 && (
                      <button type="button" className="button button-small" onClick={() => setHistory(s)}>
                        Versions ({s.versions})
                      </button>
                    )}
                  </div>
                </td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
      {history && <VersionsDialog rfqId={rfqId} column={history} onClose={() => setHistory(null)} />}
    </>
  );
}

/** Lowest total per part among quotes in the RFQ currency, when at least two can be compared. */
function lowestTotals(c: Comparison): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of c.rfq.lines) {
    const totals = c.suppliers.flatMap((s) => {
      const total = s.current?.lines.find((l) => l.partNumber === line.partNumber)?.fields.total.value;
      return total !== null && total !== undefined && s.current?.currency?.value === c.rfq.currency ? [{ id: s.supplierId, total }] : [];
    });
    if (totals.length >= 2) out.set(line.partNumber, totals.reduce((a, b) => (b.total < a.total ? b : a)).id);
  }
  return out;
}

function ColumnHead({ column }: { column: ComparisonColumn }) {
  const { current, newer } = column;
  return (
    <div className="grid-head">
      <span className="grid-supplier">{column.supplierName}</span>
      {!current && !newer && <span className="muted small">No quote yet</span>}
      {current && (
        <span className="muted small">
          Version {current.version} · {fmtDateTime(current.submittedAt)}
        </span>
      )}
      {current?.confirmed && (
        <Badge tone="good">
          Confirmed by {current.confirmed.byName}, {fmtDateTime(current.confirmed.at)}
        </Badge>
      )}
      {current && !current.confirmed && (current.openFlags > 0 ? <Badge tone="warn">{current.openFlags} to review</Badge> : <Badge tone="info">Ready to confirm</Badge>)}
      {newer && <NewerNotice newer={newer} hasCurrent={Boolean(current)} />}
    </div>
  );
}

function NewerNotice({ newer, hasCurrent }: { newer: StaffQuote; hasCurrent: boolean }) {
  if (newer.status === 'failed') {
    return (
      <span className="note note-bad small">
        Version {newer.version} could not be read: {newer.failure?.message ?? 'unknown reason'}
        {hasCurrent ? ' The figures below are from the last readable version.' : ''}
      </span>
    );
  }
  if (newer.waiting) {
    return (
      <span className="note note-warn small">
        Version {newer.version} arrived {fmtDateTime(newer.submittedAt)} and is safe. Reading is delayed; next attempt {fmtDateTime(newer.waiting.nextAttemptAt)}.
      </span>
    );
  }
  return <span className="note note-info small">Version {newer.version} is being read…</span>;
}

type CellPropsFor = (q: StaffQuote | null, id: string, target: ReviewTarget) => Omit<CellProps<number>, 'field' | 'kind' | 'label'>;

function LineRows({
  line,
  showPart,
  suppliers,
  lowest,
  cellProps,
}: {
  line: { partNumber: string; name: string };
  showPart: boolean;
  suppliers: ComparisonColumn[];
  lowest: string | null;
  cellProps: CellPropsFor;
}) {
  const lineOf = (s: ComparisonColumn) => s.current?.lines.find((l) => l.partNumber === line.partNumber) ?? null;
  return (
    <>
      {showPart && (
        <tr className="grid-part">
          <th scope="rowgroup" colSpan={suppliers.length + 1}>
            {line.partNumber} · {line.name}
          </th>
        </tr>
      )}
      {MONEY_FIELDS.map((name: MoneyField) => (
        <tr key={name} className={name === 'total' ? 'grid-total' : undefined}>
          <th scope="row" className="grid-label">
            {FIELD_LABEL[name]}
          </th>
          {suppliers.map((s) => {
            const quoted = lineOf(s);
            if (!s.current || !quoted) return <td key={s.supplierId}>{s.current ? <span className="muted">Not quoted</span> : <span className="muted">—</span>}</td>;
            return (
              <td key={s.supplierId}>
                <Cell
                  field={quoted.fields[name]}
                  kind="money"
                  label={`${FIELD_LABEL[name]}, ${s.supplierName}`}
                  tag={name === 'total' && lowest === s.supplierId ? 'Lowest' : undefined}
                  {...cellProps(s.current, `${s.current.id}|${line.partNumber}|${name}`, { kind: 'money', partNumber: line.partNumber, field: name })}
                />
              </td>
            );
          })}
        </tr>
      ))}
      <tr className="grid-check">
        <th scope="row" className="grid-label">
          Sum of the six components
        </th>
        {suppliers.map((s) => {
          const quoted = lineOf(s);
          if (!quoted) return <td key={s.supplierId} />;
          const c = quoted.consistency;
          return (
            <td key={s.supplierId} className={c.ok ? 'small' : 'small check-bad'}>
              {fmtNumber(c.sum)}{' '}
              {c.ok
                ? '= total'
                : c.missing.length > 0
                  ? `(without ${c.missing.map((m) => FIELD_LABEL[m as MoneyField].toLowerCase()).join(', ')})`
                  : c.delta !== null
                    ? `(total is ${c.delta > 0 ? 'higher' : 'lower'} by ${fmtNumber(Math.abs(c.delta))})`
                    : '(no total)'}
            </td>
          );
        })}
      </tr>
    </>
  );
}

/* ------------------------------------------------------------------ one figure */

interface CellProps<T> {
  field: StaffField<T>;
  kind: 'money' | 'currency';
  label: string;
  tag?: string | undefined;
  editable: boolean;
  editing: boolean;
  busy: boolean;
  onEdit(): void;
  onCancel(): void;
  onDecide(action: ReviewAction, value?: number | string, note?: string): void;
}

function show<T>(value: T | null, kind: 'money' | 'currency'): string {
  if (value === null) return '';
  return kind === 'money' ? fmtNumber(value as number) : String(value);
}

function Cell<T extends number | string>({ field, kind, label, tag, editable, editing, busy, onEdit, onCancel, onDecide }: CellProps<T>) {
  const state = field.needsReview ? 'flag' : field.review?.action === 'corrected' ? 'corrected' : field.review ? 'accepted' : 'plain';
  const read = field.extracted.raw ?? show(field.extracted.value, kind);

  if (editing) return <CellEditor field={field} kind={kind} label={label} busy={busy} onCancel={onCancel} onDecide={onDecide} />;

  const body: ReactNode = (
    <>
      <span className="cell-value">
        {field.value === null ? <em>Missing</em> : show(field.value, kind)}
        {tag && <span className="cell-tag">{tag}</span>}
      </span>
      {state === 'flag' && (
        <span className="cell-why">
          {field.reasons.map((r) => r.message).join(' ')}
          {field.reasons.length === 0 && field.extracted.confidence < 0.8 ? `Uncertain reading (${Math.round(field.extracted.confidence * 100)} %).` : ''}
        </span>
      )}
      {state === 'corrected' && field.review && (
        <span className="cell-why" title={`${fmtDateTime(field.review.at)}${field.review.note ? ` · ${field.review.note}` : ''}`}>
          Read as <s>{read === '' ? 'nothing' : read}</s>. Corrected by {field.review.byName}.
        </span>
      )}
      {state === 'accepted' && field.review && (
        <span className="cell-why" title={fmtDateTime(field.review.at)}>
          Accepted as read by {field.review.byName}.
        </span>
      )}
    </>
  );

  if (!editable) return <div className={`cell cell-${state}`}>{body}</div>;
  return (
    <button type="button" className={`cell cell-${state} cell-button`} onClick={onEdit} aria-label={`${label}: ${field.value === null ? 'missing' : show(field.value, kind)}${field.needsReview ? ', needs review' : ''}. Edit`}>
      {body}
    </button>
  );
}

function CellEditor<T extends number | string>({
  field,
  kind,
  label,
  busy,
  onCancel,
  onDecide,
}: Pick<CellProps<T>, 'field' | 'kind' | 'label' | 'busy' | 'onCancel' | 'onDecide'>) {
  const [text, setText] = useState(field.value === null ? '' : String(field.value));
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);

  const save = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (kind === 'currency') {
      if (!/^[A-Za-z]{3}$/.test(trimmed)) return setProblem('Enter a three-letter currency code, for example EUR.');
      return onDecide('correct', trimmed.toUpperCase(), note.trim());
    }
    // One decimal separator, dot or comma. No thousands separators, so "1,250" cannot be misread.
    if (!/^\d+([.,]\d{1,4})?$/.test(trimmed)) return setProblem('Enter an amount such as 12.50, with at most four decimals.');
    return onDecide('correct', Number(trimmed.replace(',', '.')), note.trim());
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onCancel();
    }
  };
  const source = field.extracted.source;

  return (
    <form className="cell-editor" onSubmit={save} onKeyDown={onKey}>
      <input
        autoFocus
        aria-label={`${label}: corrected value`}
        aria-invalid={problem !== null}
        inputMode={kind === 'money' ? 'decimal' : 'text'}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setProblem(null);
        }}
        onFocus={(e) => e.target.select()}
      />
      <input aria-label="Note" placeholder="Note (optional)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      {problem && <span className="cell-problem">{problem}</span>}
      <div className="cell-actions">
        <button type="submit" className="button button-small button-primary" disabled={busy}>
          Save
        </button>
        {field.extracted.value !== null && field.review?.action !== 'accepted' && (
          <button type="button" className="button button-small" disabled={busy} onClick={() => onDecide('accept', undefined, note.trim())}>
            Accept as read
          </button>
        )}
        {field.review && (
          <button type="button" className="button button-small" disabled={busy} onClick={() => onDecide('clear')}>
            Undo decision
          </button>
        )}
        <button type="button" className="button button-small button-quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <span className="cell-why">
        Read from the workbook: {field.extracted.raw ?? (field.extracted.value === null ? 'nothing' : show(field.extracted.value, kind))}
        {source ? ` (${source.sheet}, cell ${source.cell}${source.header ? `, column "${source.header}"` : ''})` : ''}
      </span>
    </form>
  );
}

/* ------------------------------------------------------------------ every version of one supplier */

function VersionsDialog({ rfqId, column, onClose }: { rfqId: string; column: ComparisonColumn; onClose(): void }) {
  const versions = useQuery({
    queryKey: ['quote-versions', rfqId, column.supplierId],
    queryFn: () => get<StaffQuote[]>(`/rfqs/${rfqId}/suppliers/${column.supplierId}/quote-versions`),
    staleTime: 0,
  });
  return (
    <Dialog open wide title={`Quote versions · ${column.supplierName}`} onClose={onClose}>
      <p className="muted small">Every upload is kept. A new version never replaces an old one.</p>
      {versions.isPending && <Loading />}
      {versions.error && <ErrorNote error={versions.error} />}
      {versions.data && (
        <table className="table">
          <thead>
            <tr>
              <th>Version</th>
              <th>Round</th>
              <th>Submitted</th>
              <th>Status</th>
              <th className="num">Total unit price</th>
              <th>Workbook</th>
            </tr>
          </thead>
          <tbody>
            {versions.data.map((v) => (
              <tr key={v.id}>
                <td>{v.version}</td>
                <td>{v.round}</td>
                <td>{fmtDateTime(v.submittedAt)}</td>
                <td>
                  {v.status === 'extracted' ? (v.confirmed ? 'Confirmed' : v.openFlags > 0 ? `Read, ${v.openFlags} to review` : 'Read') : null}
                  {v.status === 'failed' ? `Could not be read: ${v.failure?.message ?? ''}` : null}
                  {inMotion(v) ? 'Being read' : null}
                </td>
                <td className="num">
                  {v.lines.map((l) => fmtNumber(l.fields.total.value)).join(' / ')} {v.currency?.value ?? ''}
                </td>
                <td>
                  <button type="button" className="link" onClick={() => void downloadFile(`/files/${v.fileId}/download`, 'quote.xlsx').catch(toast.error)}>
                    Download
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Dialog>
  );
}
