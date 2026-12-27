import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { get, keys, type AuditEntry, type ChainReport } from '../api';
import { fmtDateTime, humanise } from '../format';
import { ErrorNote, Loading } from '../ui';

interface AuditPage {
  entries: AuditEntry[];
  nextBeforeSeq: number | null;
}

/** Read-only. Entries are numbered without gaps and each carries the hash of the one before it. */
export function Audit() {
  const [filter, setFilter] = useState('');
  const pages = useInfiniteQuery({
    queryKey: keys.audit,
    queryFn: ({ pageParam }) => get<AuditPage>(`/audit?limit=100${pageParam ? `&beforeSeq=${pageParam}` : ''}`),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextBeforeSeq ?? undefined,
    staleTime: 0,
  });
  const verify = useMutation({ mutationFn: () => get<ChainReport>('/audit/verify') });

  const needle = filter.trim().toLowerCase();
  const entries = (pages.data?.pages.flatMap((p) => p.entries) ?? []).filter(
    (e) => needle === '' || `${e.action} ${e.actor.name} ${e.entity.type} ${JSON.stringify(e.data)}`.toLowerCase().includes(needle),
  );

  return (
    <>
      <div className="page-head">
        <h1>Audit log</h1>
        <div className="button-row">
          <input type="search" placeholder="Filter loaded entries" aria-label="Filter loaded entries" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <button type="button" className="button" onClick={() => void pages.refetch()}>
            Refresh
          </button>
          <button type="button" className="button button-primary" disabled={verify.isPending} onClick={() => verify.mutate()}>
            {verify.isPending ? 'Checking…' : 'Verify chain'}
          </button>
        </div>
      </div>

      {verify.data && (
        <div className={verify.data.ok ? 'note note-good' : 'note note-bad'} role="status">
          {verify.data.ok
            ? `The chain is intact: ${verify.data.entries} entries, head hash ${verify.data.headHash.slice(0, 16)}…`
            : `The chain is broken at entry ${verify.data.brokenAtSeq}: ${verify.data.problem}`}
        </div>
      )}
      {verify.error && <ErrorNote error={verify.error} />}
      {pages.isPending && <Loading />}
      {pages.error && <ErrorNote error={pages.error} retry={() => void pages.refetch()} />}

      {pages.data && (
        <div className="card table-card">
          <table className="table table-audit">
            <thead>
              <tr>
                <th className="num">No.</th>
                <th>Time</th>
                <th>Who</th>
                <th>What</th>
                <th>Details</th>
                <th>Hash</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td className="num">{e.seq}</td>
                  <td>{fmtDateTime(e.at)}</td>
                  <td>
                    {e.actor.name}
                    <span className="muted small"> {e.actor.kind === 'system' ? 'system' : e.actor.role}</span>
                  </td>
                  <td>{humanise(e.action)}</td>
                  <td className="audit-data">{summarise(e.data)}</td>
                  <td className="mono small" title={`${e.hash}\nprevious: ${e.prevHash}`}>
                    {e.hash.slice(0, 10)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages.hasNextPage && (
        <p className="pad">
          <button type="button" className="button" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
            Load older entries
          </button>
        </p>
      )}
    </>
  );
}

function summarise(data: Record<string, unknown>): string {
  return Object.entries(data)
    .map(([key, value]) => `${key}: ${typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}`)
    .join(' · ');
}
