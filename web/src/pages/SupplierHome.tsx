import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { get, keys, type Invitation } from '../api';
import { useUser } from '../auth';
import { fmtDateTime, fmtSpan } from '../format';
import { Badge, Empty, ErrorNote, Loading, useNow } from '../ui';

interface Notice {
  id: string;
  type: string;
  rfqId: string | null;
  params: { rfqNumber?: string; deadline?: string; hasQuote?: boolean; awarded?: boolean; sharePct?: number };
  createdAt: string;
}

function noticeText(n: Notice): string {
  const rfq = n.params.rfqNumber ?? 'An RFQ';
  switch (n.type) {
    case 'rfq_invitation':
      return `You are invited to quote on ${rfq}. Respond by ${fmtDateTime(n.params.deadline)}.`;
    case 'rfq_reminder':
      return `${rfq} closes in 24 hours, at ${fmtDateTime(n.params.deadline)}.${n.params.hasQuote ? '' : ' We have no quote from you yet.'}`;
    case 'rfq_closed':
      return `${rfq} is closed. Quotes can no longer be submitted.`;
    case 'award_result':
      return n.params.awarded ? `${rfq}: you were awarded ${n.params.sharePct} % of the business.` : `${rfq}: the business was awarded to another supplier.`;
    default:
      return `${rfq}: ${n.type.replace(/_/g, ' ')}.`;
  }
}

/** A supplier's whole world: the RFQs it was invited to. Nothing here names another supplier. */
export function SupplierHome() {
  const user = useUser();
  const navigate = useNavigate();
  const now = useNow();
  const invitations = useQuery({ queryKey: keys.invitations, queryFn: () => get<Invitation[]>('/supplier/invitations') });
  const notices = useQuery({ queryKey: ['notifications'], queryFn: () => get<Notice[]>('/notifications') });

  return (
    <>
      <div className="page-head">
        <h1>Invitations</h1>
        <span className="muted">{user.supplier?.name}</span>
      </div>
      {invitations.isPending && <Loading />}
      {invitations.error && <ErrorNote error={invitations.error} retry={() => void invitations.refetch()} />}
      {invitations.data?.length === 0 && <Empty>You have not been invited to an RFQ yet.</Empty>}
      {invitations.data && invitations.data.length > 0 && (
        <div className="card table-card">
          <table className="table table-rows">
            <thead>
              <tr>
                <th>RFQ</th>
                <th>Part</th>
                <th>Status</th>
                <th>Respond by</th>
                <th>Your quote</th>
              </tr>
            </thead>
            <tbody>
              {invitations.data.map((inv) => {
                const left = new Date(inv.deadline).getTime() - now.getTime();
                return (
                  <tr key={inv.id} onClick={() => void navigate(`/supplier/rfqs/${inv.id}`)}>
                    <td>
                      <Link to={`/supplier/rfqs/${inv.id}`} onClick={(e) => e.stopPropagation()}>
                        {inv.number}
                      </Link>
                    </td>
                    <td>
                      {inv.lines.map((l) => l.partNumber).join(', ')} <span className="muted">{inv.title}</span>
                    </td>
                    <td>{inv.state === 'open' ? <Badge tone="good">Open</Badge> : <Badge>Closed</Badge>}</td>
                    <td>
                      {fmtDateTime(inv.deadline)}
                      {inv.state === 'open' && <span className="muted"> · {fmtSpan(left)} left</span>}
                    </td>
                    <td>{inv.latestVersion > 0 ? `Version ${inv.latestVersion} submitted` : <span className="muted">Not submitted</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {notices.data && notices.data.length > 0 && (
        <section className="card">
          <div className="card-head">
            <h2>Messages</h2>
          </div>
          <ul className="plain-list">
            {notices.data.map((n) => (
              <li key={n.id} className="notice">
                <span className="muted small">{fmtDateTime(n.createdAt)}</span> {noticeText(n)}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
