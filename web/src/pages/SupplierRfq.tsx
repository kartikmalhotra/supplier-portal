import { useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useRef, useState, type DragEvent } from 'react';
import { Link, useParams } from 'react-router';
import { downloadFile, get, keys, MONEY_FIELDS, uploadFile, type Invitation, type SupplierField, type SupplierQuote } from '../api';
import { useUser } from '../auth';
import { FIELD_LABEL, fmtBytes, fmtDateTime, fmtInt, fmtNumber, fmtSpan } from '../format';
import { useLiveStatus } from '../live';
import { Badge, ErrorNote, Loading, toast, useNow } from '../ui';

const PartViewer = lazy(() => import('../viewer/PartViewer'));

const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const inMotion = (q: SupplierQuote) => q.status === 'queued' || q.status === 'processing';

export function SupplierRfq() {
  const { rfqId = '' } = useParams();
  const user = useUser();
  const live = useLiveStatus((s) => s.status);
  const invitation = useQuery({ queryKey: keys.invitation(rfqId), queryFn: () => get<Invitation>(`/supplier/invitations/${rfqId}`) });
  const quotes = useQuery({
    queryKey: keys.ownQuotes(rfqId),
    queryFn: () => get<SupplierQuote[]>(`/supplier/invitations/${rfqId}/quotes`),
    // The socket rings when reading finishes. If it is down, ask every few seconds while a version is in motion.
    refetchInterval: (query) => (live !== 'live' && query.state.data?.some(inMotion) ? 3_000 : false),
  });

  if (invitation.isPending) return <Loading />;
  if (invitation.error) return <ErrorNote error={invitation.error} retry={() => void invitation.refetch()} />;
  const inv = invitation.data;
  const line = inv.lines[0];
  const blocked = user.supplier?.state === 'blocked';

  return (
    <>
      <p className="crumb">
        <Link to="/supplier">Invitations</Link> / {inv.number}
      </p>
      <div className="page-head">
        <h1>
          {inv.number} {inv.state === 'open' ? <Badge tone="good">Open</Badge> : <Badge>Closed</Badge>}
        </h1>
      </div>
      <DeadlineFacts inv={inv} />

      <div className="columns columns-quote">
        <section className="card">
          <div className="card-head">
            <h2>Your quote</h2>
            <button type="button" className="link" onClick={() => void downloadFile('/templates/cost-breakdown', 'cost-breakdown-template.xlsx').catch(toast.error)}>
              Download the cost breakdown template
            </button>
          </div>
          <Uploader rfqId={rfqId} open={inv.state === 'open'} blocked={blocked} hasQuote={inv.latestVersion > 0} />
          {quotes.isPending && <Loading />}
          {quotes.error && <ErrorNote error={quotes.error} retry={() => void quotes.refetch()} />}
          {quotes.data?.map((q, index) => <VersionCard key={q.id} quote={q} newest={index === 0} currency={inv.currency} />)}
        </section>

        {line && (
          <section className="card card-viewer">
            <div className="card-head">
              <h2>
                {line.partNumber} rev {line.revision} · {line.name}
              </h2>
            </div>
            <Suspense fallback={<Loading label="Loading the 3D viewer" />}>
              <PartViewer partId={line.partId} rfqId={rfqId} threadId={user.supplier?.id ?? null} threadLabel="the buyer" canComment={!blocked} />
            </Suspense>
          </section>
        )}
      </div>
    </>
  );
}

function DeadlineFacts({ inv }: { inv: Invitation }) {
  const now = useNow(15_000);
  const left = new Date(inv.deadline).getTime() - now.getTime();
  return (
    <dl className="facts">
      <div>
        <dt>Respond by</dt>
        <dd>
          {fmtDateTime(inv.deadline, inv.timezone)}
          <span className="muted"> · {fmtDateTime(inv.deadline)} your time</span>
        </dd>
      </div>
      <div>
        <dt>Time left</dt>
        <dd>{inv.state === 'open' && left > 0 ? fmtSpan(left) : 'Closed'}</dd>
      </div>
      <div>
        <dt>Annual quantity</dt>
        <dd>{inv.lines.map((l) => fmtInt(l.quantity)).join(', ')}</dd>
      </div>
      <div>
        <dt>Quote in</dt>
        <dd>{inv.currency}</dd>
      </div>
    </dl>
  );
}

/**
 * Upload. The server stamps the arrival time before it reads the file, so a quote sent before the
 * deadline counts even if reading it finishes later. The answer is "received"; reading happens in
 * the background and the status below follows it.
 */
function Uploader({ rfqId, open, blocked, hasQuote }: { rfqId: string; open: boolean; blocked: boolean; hasQuote: boolean }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [over, setOver] = useState(false);

  const submit = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (!/\.xlsx$/i.test(file.name)) return setError(new Error('Upload the cost breakdown as an Excel workbook (.xlsx).'));
    if (file.size > MAX_UPLOAD_BYTES) return setError(new Error(`The file is ${fmtBytes(file.size)}. The limit is 30 MB.`));
    setProgress(0);
    try {
      const created = await uploadFile<SupplierQuote>(`/supplier/invitations/${rfqId}/quotes`, file, setProgress);
      qc.setQueryData<SupplierQuote[]>(keys.ownQuotes(rfqId), (old) => [created, ...(old ?? []).filter((q) => q.id !== created.id)]);
      void qc.invalidateQueries({ queryKey: keys.invitation(rfqId) });
      toast.ok(`Version ${created.version} received ${fmtDateTime(created.submittedAt)}. It is being read now.`);
    } catch (err) {
      setError(err);
      void qc.invalidateQueries({ queryKey: keys.invitation(rfqId) });
    } finally {
      setProgress(null);
      if (input.current) input.current.value = '';
    }
  };

  if (blocked) return <p className="note note-bad">Your company is blocked, so quotes cannot be submitted.</p>;
  if (!open) return <p className="note note-info">This RFQ is closed. Quotes can no longer be submitted or revised.</p>;

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void submit(e.dataTransfer.files[0]);
  };
  return (
    <div
      className={over ? 'dropzone dropzone-over' : 'dropzone'}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <input ref={input} id="quote-file" type="file" accept=".xlsx" className="visually-hidden" disabled={progress !== null} onChange={(e) => void submit(e.target.files?.[0])} />
      <label htmlFor="quote-file" className={progress === null ? 'button button-primary' : 'button button-primary button-disabled'}>
        {hasQuote ? 'Upload a revised workbook' : 'Upload your cost breakdown'}
      </label>
      <span className="muted small"> or drop the .xlsx file here. Each upload becomes a new version; earlier versions are kept.</span>
      {progress !== null && (
        <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} aria-label="Upload progress">
          <div style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}
      {error !== null && <ErrorNote error={error} />}
    </div>
  );
}

function StatusBadge({ quote }: { quote: SupplierQuote }) {
  if (quote.status === 'failed') return <Badge tone="bad">Could not be read</Badge>;
  if (quote.status === 'extracted') return quote.flagged > 0 ? <Badge tone="warn">Read · {quote.flagged} to check</Badge> : <Badge tone="good">Read</Badge>;
  if (quote.waiting) return <Badge tone="warn">Received · reading delayed</Badge>;
  return <Badge tone="info">{quote.status === 'processing' ? 'Being read…' : 'Received · waiting to be read'}</Badge>;
}

function VersionCard({ quote, newest, currency }: { quote: SupplierQuote; newest: boolean; currency: string }) {
  return (
    <details className="version" open={newest}>
      <summary>
        <strong>Version {quote.version}</strong>
        <StatusBadge quote={quote} />
        <span className="muted small">
          {quote.file ? `${quote.file.name} · ${fmtBytes(quote.file.bytes)} · ` : ''}submitted {fmtDateTime(quote.submittedAt)}
        </span>
      </summary>
      <div className="version-body" role="status">
        {inMotion(quote) && !quote.waiting && <p>Your workbook arrived and counts as submitted at the time above. We are reading the figures; this page updates by itself.</p>}
        {quote.waiting && (
          <p className="note note-warn">
            Your workbook arrived and counts as submitted at the time above. Reading it is delayed on our side; the next attempt is at {fmtDateTime(quote.waiting.nextAttemptAt)}. You do not need to upload again.
          </p>
        )}
        {quote.status === 'failed' && <p className="note note-bad">{quote.failure?.message ?? 'The file could not be read.'} Correct the file and upload it again.</p>}
        {quote.status === 'extracted' && (
          <>
            <p className={quote.flagged > 0 ? 'note note-warn' : 'muted small'}>
              {quote.flagged > 0
                ? `${quote.flagged} figure${quote.flagged === 1 ? '' : 's'} could not be read with confidence. The buyer will see the same notes. You can correct the workbook and upload a new version.`
                : 'Every figure was read. This is what the buyer sees.'}
            </p>
            <table className="table table-compact">
              <thead>
                <tr>
                  <th>Figure</th>
                  {quote.lines.map((l) => (
                    <th key={l.partNumber} className="num">
                      {l.partNumber}
                    </th>
                  ))}
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {quote.currency && (
                  <tr className={quote.currency.flagged ? 'row-flag' : undefined}>
                    <th scope="row">Currency</th>
                    <td className="num" colSpan={quote.lines.length}>
                      {quote.currency.value ?? <em>Missing</em>}
                    </td>
                    <td className="small">{quote.currency.reasons.map((r) => r.message).join(' ') || (quote.currency.value !== currency ? `The RFQ asks for ${currency}.` : '')}</td>
                  </tr>
                )}
                {MONEY_FIELDS.map((name) => {
                  const fields = quote.lines.map((l) => l.fields[name]);
                  const flagged = fields.some((f) => f.flagged);
                  return (
                    <tr key={name} className={flagged ? 'row-flag' : undefined}>
                      <th scope="row">{FIELD_LABEL[name]}</th>
                      {fields.map((f, i) => (
                        <td key={quote.lines[i]?.partNumber ?? i} className="num">
                          <ReadValue field={f} />
                        </td>
                      ))}
                      <td className="small">{fields.flatMap((f) => f.reasons.map((r) => r.message)).join(' ')}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {quote.documentFlags.map((f) => (
              <p key={f.code + f.message} className="muted small">
                {f.message}
              </p>
            ))}
          </>
        )}
        {quote.file && (
          <button type="button" className="link small" onClick={() => void downloadFile(`/files/${quote.file?.id}/download`, quote.file?.name ?? 'quote.xlsx').catch(toast.error)}>
            Download this workbook
          </button>
        )}
      </div>
    </details>
  );
}

function ReadValue({ field }: { field: SupplierField<number> }) {
  if (field.value === null) return field.raw ? <em>“{field.raw}”</em> : <em>Missing</em>;
  return <>{fmtNumber(field.value)}</>;
}
