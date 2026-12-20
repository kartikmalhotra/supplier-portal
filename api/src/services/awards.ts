import { ObjectId } from 'mongodb';
import { actorOf, type AuthContext } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { effectiveValue } from '../domain/quoteMath.js';
import { isBidListEligible } from '../domain/supplierStateMachine.js';
import { addWorkingDays } from '../domain/workingDays.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import type { ApprovalDoc, AwardDoc } from '../types.js';
import type { Tx } from './audit.js';
import { hex, staffOnly } from './common.js';
import { notify } from './notifications.js';
import { moveRfqForAward } from './rfqs.js';
import { applySupplierTransition } from './suppliers.js';

export interface AwardInput {
  allocations: { supplierId: ObjectId; sharePct: number }[];
  rationale: string;
}

/**
 * The buyer recommends a winner, or a share of business split across suppliers, and sends it for
 * approval. Every quote in the split must have been confirmed by the buyer first: an award is never
 * built on figures nobody checked.
 */
export async function recommendAward(ctx: AppContext, auth: AuthContext, rfqId: ObjectId, input: AwardInput) {
  const ids = input.allocations.map((a) => hex(a.supplierId));
  if (new Set(ids).size !== ids.length) throw unprocessable('DUPLICATE_SUPPLIER', 'Each supplier can appear once in the split.');
  const totalShare = input.allocations.reduce((sum, a) => sum + a.sharePct, 0);
  if (totalShare !== 100) throw unprocessable('SHARE_NOT_100', `Shares must add up to 100 %. They add up to ${totalShare} %.`, { totalShare });

  await ctx.audit.transaction(async (tx) => {
    const { session } = tx;
    const rfq = await ctx.c.rfqs.findOne({ _id: rfqId }, { session });
    if (!rfq) throw notFound('RFQ');

    const allocations: AwardDoc['allocations'] = [];
    const snapshot: { supplierId: string; name: string; sharePct: number; totalUnitPrice: number; version: number }[] = [];
    for (const allocation of input.allocations) {
      const invitation = await ctx.c.invitations.findOne({ rfqId, supplierId: allocation.supplierId }, { session });
      const supplier = invitation ? await ctx.c.suppliers.findOne({ _id: allocation.supplierId }, { session }) : null;
      if (!supplier) throw unprocessable('NOT_INVITED', 'An award can only go to a supplier invited to this RFQ.');
      if (!isBidListEligible(supplier.state)) {
        throw unprocessable('AWARD_SUPPLIER_NOT_ELIGIBLE', `${supplier.name} is ${supplier.state} and cannot be awarded business.`);
      }
      const quote = await ctx.c.quoteVersions.findOne(
        { rfqId, supplierId: allocation.supplierId, status: 'extracted' },
        { session, sort: { version: -1 } },
      );
      if (!quote?.confirmed) {
        throw conflict('QUOTE_NOT_CONFIRMED', `Confirm the figures of ${supplier.name}'s latest quote before recommending an award.`, {
          supplierId: hex(supplier._id),
        });
      }
      const totalUnitPrice = quote.lines.reduce((sum, line) => sum + (effectiveValue(line.fields.total) ?? 0), 0);
      allocations.push({ supplierId: supplier._id, sharePct: allocation.sharePct, quoteVersionId: quote._id, totalUnitPrice });
      snapshot.push({ supplierId: hex(supplier._id), name: supplier.name, sharePct: allocation.sharePct, totalUnitPrice, version: quote.version });
    }

    const now = ctx.clock.now();
    const approvalId = new ObjectId();
    const award: AwardDoc = {
      _id: new ObjectId(),
      rfqId,
      status: 'pending_approval',
      allocations,
      rationale: input.rationale.trim(),
      recommendedBy: auth.userId,
      recommendedAt: now,
      approvalId,
    };
    const approval: ApprovalDoc = {
      _id: approvalId,
      type: 'award',
      rfqId,
      awardId: award._id,
      status: 'pending',
      snapshot: { rfqNumber: rfq.number, currency: rfq.currency, allocations: snapshot, rationale: award.rationale },
      requestedBy: auth.userId,
      requestedAt: now,
      dueAt: addWorkingDays(now, ctx.config.APPROVAL_SLA_WORKING_DAYS, ctx.calendar),
    };
    await ctx.c.awards.insertOne(award, { session });
    await ctx.c.approvals.insertOne(approval, { session });
    await moveRfqForAward(ctx, tx, rfqId, 'recommend_award', auth, { awardId: hex(award._id) });

    tx.audit({
      actor: actorOf(auth),
      action: 'award.recommended',
      entity: { type: 'award', id: hex(award._id) },
      rfqId: hex(rfqId),
      data: { rfqNumber: rfq.number, allocations: snapshot, rationale: award.rationale },
    });
    tx.audit({
      actor: actorOf(auth),
      action: 'approval.requested',
      entity: { type: 'approval', id: hex(approvalId) },
      rfqId: hex(rfqId),
      data: { type: 'award', rfqNumber: rfq.number, dueAt: approval.dueAt },
    });
    await notify(ctx, tx, { role: 'manager', type: 'approval_requested', rfqId, params: { rfqNumber: rfq.number, kind: 'award' } });
    tx.afterCommit(() => ctx.events.publish({ type: 'approval.updated', audience: staffOnly, rfqId: hex(rfqId), approvalId: hex(approvalId) }));
  });
}

/**
 * Called by the approvals service inside its transaction. On approval each winner that is still
 * Approved becomes Active through the supplier state machine; one that is already Active stays so.
 */
export async function decideAward(ctx: AppContext, tx: Tx, auth: AuthContext, approval: ApprovalDoc, approve: boolean): Promise<void> {
  const { session } = tx;
  const award = approval.awardId ? await ctx.c.awards.findOne({ _id: approval.awardId }, { session }) : null;
  if (!award) throw notFound('Award');
  const now = ctx.clock.now();

  if (!approve) {
    await ctx.c.awards.updateOne({ _id: award._id }, { $set: { status: 'rejected', decidedBy: auth.userId, decidedAt: now } }, { session });
    await moveRfqForAward(ctx, tx, award.rfqId, 'reject_award', auth, { awardId: hex(award._id) });
    tx.audit({ actor: actorOf(auth), action: 'award.rejected', entity: { type: 'award', id: hex(award._id) }, rfqId: hex(award.rfqId), data: {} });
    return;
  }

  for (const allocation of award.allocations) {
    const supplier = await ctx.c.suppliers.findOne({ _id: allocation.supplierId }, { session });
    if (!supplier) throw notFound('Supplier');
    if (supplier.state === 'approved') {
      // The manager's approval is the cause; the state machine only lets the system fire "award".
      await applySupplierTransition(ctx, tx, supplier._id, 'award', { kind: 'system', actor: actorOf(auth) }, { rfqId: award.rfqId });
    } else if (supplier.state !== 'active') {
      throw conflict(
        'AWARD_SUPPLIER_NOT_ELIGIBLE',
        `${supplier.name} is ${supplier.state} and cannot be awarded business. Reject this recommendation so the buyer can change it.`,
        { supplierId: hex(supplier._id), state: supplier.state },
      );
    }
  }

  await ctx.c.awards.updateOne({ _id: award._id }, { $set: { status: 'approved', decidedBy: auth.userId, decidedAt: now } }, { session });
  const rfq = await moveRfqForAward(ctx, tx, award.rfqId, 'approve_award', auth, { awardId: hex(award._id) });

  const shareBySupplier = new Map(award.allocations.map((a) => [hex(a.supplierId), a.sharePct]));
  for (const entry of rfq.bidList) {
    const sharePct = shareBySupplier.get(hex(entry.supplierId)) ?? 0;
    const outcome = { awarded: sharePct > 0, sharePct };
    await ctx.c.invitations.updateOne({ rfqId: rfq._id, supplierId: entry.supplierId }, { $set: { outcome } }, { session });
    // Each supplier is told its own outcome and nothing about anyone else's.
    await notify(ctx, tx, { supplierId: entry.supplierId, type: 'award_result', rfqId: rfq._id, params: { rfqNumber: rfq.number, ...outcome } });
  }
  tx.audit({
    actor: actorOf(auth),
    action: 'award.approved',
    entity: { type: 'award', id: hex(award._id) },
    rfqId: hex(award.rfqId),
    data: {
      rfqNumber: rfq.number,
      allocations: award.allocations.map((a) => ({ supplierId: hex(a.supplierId), sharePct: a.sharePct, totalUnitPrice: a.totalUnitPrice })),
    },
  });
}
