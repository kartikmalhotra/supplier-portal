import type { ObjectId } from 'mongodb';
import { actorOf, type AuthContext } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import type { ApprovalStatus } from '../types.js';
import { SYSTEM_ACTOR } from './audit.js';
import { decideAward } from './awards.js';
import { hex, staffOnly } from './common.js';
import { notify } from './notifications.js';
import { approvalDto, decideBidList } from './rfqs.js';

export async function listApprovals(ctx: AppContext, status?: ApprovalStatus) {
  const approvals = await ctx.c.approvals
    .find(status ? { status } : {})
    .sort({ requestedAt: -1 })
    .limit(200)
    .toArray();
  const rfqs = await ctx.c.rfqs
    .find({ _id: { $in: approvals.map((a) => a.rfqId) } }, { projection: { number: 1, title: 1, status: 1 } })
    .toArray();
  const rfqById = new Map(rfqs.map((r) => [hex(r._id), r]));
  const now = ctx.clock.now();
  return approvals.map((a) => {
    const rfq = rfqById.get(hex(a.rfqId));
    return { ...approvalDto(a, now), rfq: rfq ? { number: rfq.number, title: rfq.title, status: rfq.status } : null };
  });
}

/**
 * A manager approves or rejects. The decision, the RFQ transition it causes and (for an award) the
 * supplier state changes commit in one transaction.
 */
export async function decideApproval(
  ctx: AppContext,
  auth: AuthContext,
  approvalId: ObjectId,
  decision: 'approve' | 'reject',
  comment?: string,
) {
  if (decision === 'reject' && !comment?.trim()) {
    throw unprocessable('COMMENT_REQUIRED', 'Say why you are rejecting, so the buyer knows what to change.');
  }
  await ctx.audit.transaction(async (tx) => {
    const approval = await ctx.c.approvals.findOne({ _id: approvalId }, { session: tx.session });
    if (!approval) throw notFound('Approval');
    if (approval.status !== 'pending') {
      throw conflict('APPROVAL_NOT_PENDING', `This approval is already ${approval.status}.`, { status: approval.status });
    }
    // Four-eyes: roles already separate requester and approver; this holds even if one person held both.
    if (approval.requestedBy.equals(auth.userId)) {
      throw forbidden('FOUR_EYES', 'An approval cannot be decided by the person who requested it.');
    }
    const status: ApprovalStatus = decision === 'approve' ? 'approved' : 'rejected';
    const result = await ctx.c.approvals.updateOne(
      { _id: approvalId, status: 'pending' },
      { $set: { status, decidedBy: auth.userId, decidedAt: ctx.clock.now(), ...(comment?.trim() ? { comment: comment.trim() } : {}) } },
      { session: tx.session },
    );
    if (result.modifiedCount !== 1) throw conflict('CONCURRENT_UPDATE', 'Someone else decided this approval first.');

    tx.audit({
      actor: actorOf(auth),
      action: `approval.${status}`,
      entity: { type: 'approval', id: hex(approvalId) },
      rfqId: hex(approval.rfqId),
      data: { type: approval.type, comment: comment?.trim() || null, wasEscalated: Boolean(approval.escalatedAt) },
    });

    if (approval.type === 'bid_list') await decideBidList(ctx, tx, auth, approval, decision === 'approve');
    else await decideAward(ctx, tx, auth, approval, decision === 'approve');

    tx.afterCommit(() =>
      ctx.events.publish({ type: 'approval.updated', audience: staffOnly, rfqId: hex(approval.rfqId), approvalId: hex(approvalId) }),
    );
  });
}

/**
 * Escalates approvals left untouched past their working-day limit. Runs on every scheduler tick.
 * The conditional update makes it safe to run from several processes: only one of them marks a given approval.
 */
export async function escalateOverdueApprovals(ctx: AppContext): Promise<number> {
  const now = ctx.clock.now();
  const overdue = await ctx.c.approvals
    .find({ status: 'pending', dueAt: { $lte: now }, escalatedAt: { $exists: false } })
    .toArray();
  let escalated = 0;
  for (const approval of overdue) {
    const didEscalate = await ctx.audit.transaction(async (tx) => {
      const claimed = await ctx.c.approvals.updateOne(
        { _id: approval._id, status: 'pending', escalatedAt: { $exists: false } },
        { $set: { escalatedAt: now } },
        { session: tx.session },
      );
      if (claimed.modifiedCount !== 1) return false;
      const rfq = await ctx.c.rfqs.findOne({ _id: approval.rfqId }, { session: tx.session, projection: { number: 1 } });
      tx.audit({
        actor: SYSTEM_ACTOR,
        action: 'approval.escalated',
        entity: { type: 'approval', id: hex(approval._id) },
        rfqId: hex(approval.rfqId),
        data: {
          type: approval.type,
          rfqNumber: rfq?.number ?? null,
          dueAt: approval.dueAt,
          overdueHours: Math.round(((now.getTime() - approval.dueAt.getTime()) / 3_600_000) * 10) / 10,
          escalatedTo: 'manager',
        },
      });
      await notify(ctx, tx, {
        role: 'manager',
        type: 'approval_escalated',
        rfqId: approval.rfqId,
        params: { rfqNumber: rfq?.number ?? '', kind: approval.type, dueAt: approval.dueAt },
      });
      tx.afterCommit(() =>
        ctx.events.publish({ type: 'approval.updated', audience: staffOnly, rfqId: hex(approval.rfqId), approvalId: hex(approval._id) }),
      );
      return true;
    });
    if (didEscalate) escalated += 1;
  }
  return escalated;
}
