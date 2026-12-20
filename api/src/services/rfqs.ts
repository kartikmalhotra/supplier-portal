import { DateTime } from 'luxon';
import { ObjectId } from 'mongodb';
import { actorOf, transitionActorOf, type AuthContext } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { allowedRfqEvents, decideRfqTransition, type RfqEvent } from '../domain/rfqStateMachine.js';
import { isBidListEligible } from '../domain/supplierStateMachine.js';
import { addCalendarDaysAt, addWorkingDays } from '../domain/workingDays.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import type { ApprovalDoc, AuditActor, AwardDoc, InvitationDoc, RfqDoc, Role, SupplierDoc } from '../types.js';
import { SYSTEM_ACTOR, type Tx } from './audit.js';
import { hex, nextCounter, staffAnd, staffOnly } from './common.js';
import { notify } from './notifications.js';

/* ------------------------------------------------------------------ the bid list rule */

/**
 * The bid list rule: only Approved or Active suppliers may be on a bid list.
 * Checked when the list is set, when it is submitted, when it is approved and again when the RFQ is
 * sent, because a supplier can be blocked between any two of those steps.
 */
export async function assertBidListEligible(ctx: AppContext, supplierIds: ObjectId[], tx?: Tx): Promise<SupplierDoc[]> {
  const unique = [...new Map(supplierIds.map((id) => [hex(id), id])).values()];
  const suppliers = await ctx.c.suppliers.find({ _id: { $in: unique } }, { session: tx?.session }).toArray();
  if (suppliers.length !== unique.length) {
    const found = new Set(suppliers.map((s) => hex(s._id)));
    throw unprocessable('UNKNOWN_SUPPLIER', 'The bid list names a supplier that does not exist.', {
      supplierIds: unique.map(hex).filter((id) => !found.has(id)),
    });
  }
  const ineligible = suppliers.filter((s) => !isBidListEligible(s.state));
  if (ineligible.length > 0) {
    throw unprocessable(
      'BID_LIST_INELIGIBLE',
      `Only Approved or Active suppliers can be on a bid list. Not eligible: ${ineligible.map((s) => `${s.name} (${s.state})`).join(', ')}.`,
      { suppliers: ineligible.map((s) => ({ id: hex(s._id), name: s.name, state: s.state })) },
    );
  }
  return suppliers;
}

/* ------------------------------------------------------------------ transitions */

/** The only code path that writes `rfq.status`. Same pattern as applySupplierTransition. */
async function applyRfqTransition(
  ctx: AppContext,
  tx: Tx,
  rfq: RfqDoc,
  event: RfqEvent,
  by: { kind: 'buyer' | 'manager' | 'system'; actor: AuditActor },
  extra: { set?: Partial<RfqDoc>; data?: Record<string, unknown> } = {},
): Promise<RfqDoc> {
  const to = decideRfqTransition(rfq.status, event, by.kind);
  const updated = await ctx.c.rfqs.findOneAndUpdate(
    { _id: rfq._id, status: rfq.status, version: rfq.version },
    { $set: { ...extra.set, status: to, updatedAt: ctx.clock.now() }, $inc: { version: 1 } },
    { session: tx.session, returnDocument: 'after' },
  );
  if (!updated) throw conflict('CONCURRENT_UPDATE', 'The RFQ changed while you were working. Reload and try again.');
  tx.audit({
    actor: by.actor,
    action: 'rfq.status_changed',
    entity: { type: 'rfq', id: hex(rfq._id) },
    rfqId: hex(rfq._id),
    data: { number: rfq.number, from: rfq.status, to, event, ...extra.data },
  });
  tx.afterCommit(() => publishRfqUpdate(ctx, updated));
  return updated;
}

function publishRfqUpdate(ctx: AppContext, rfq: RfqDoc): void {
  // Suppliers learn about an RFQ only once it has been sent to them.
  const suppliers = rfq.sentAt ? rfq.bidList.map((b) => b.supplierId) : [];
  ctx.events.publish({ type: 'rfq.updated', audience: staffAnd(...suppliers), rfqId: hex(rfq._id) });
}

async function loadRfq(ctx: AppContext, rfqId: ObjectId, tx?: Tx): Promise<RfqDoc> {
  const rfq = await ctx.c.rfqs.findOne({ _id: rfqId }, { session: tx?.session });
  if (!rfq) throw notFound('RFQ');
  return rfq;
}

/* ------------------------------------------------------------------ create and bid list */

export interface CreateRfqInput {
  partId: ObjectId;
  title?: string;
  currency: string;
  quantity: number;
  deadline?: Date;
  supplierIds: ObjectId[];
  /** Create and request approval of the bid list in one step. */
  submit: boolean;
}

export async function createRfq(ctx: AppContext, auth: AuthContext, input: CreateRfqInput) {
  const part = await ctx.c.parts.findOne({ _id: input.partId });
  if (!part) throw unprocessable('UNKNOWN_PART', 'The part requirement does not exist.');

  const now = ctx.clock.now();
  const zone = ctx.config.BUSINESS_TIMEZONE;
  const deadline = input.deadline ?? addCalendarDaysAt(now, ctx.config.RFQ_RESPONSE_DAYS, zone, 17);
  if (deadline.getTime() <= now.getTime()) throw unprocessable('DEADLINE_IN_PAST', 'The response deadline must be in the future.');

  const rfq = await ctx.audit.transaction(async (tx) => {
    await assertBidListEligible(ctx, input.supplierIds, tx);
    const year = DateTime.fromJSDate(now, { zone }).year;
    const seq = await nextCounter(ctx, `rfq-${year}`, tx.session);
    const doc: RfqDoc = {
      _id: new ObjectId(),
      number: `RFQ-${year}-${String(seq).padStart(4, '0')}`,
      title: input.title?.trim() || part.name,
      status: 'draft',
      // The requirement is copied, not referenced: a later PLM change must not alter an RFQ in flight.
      lines: [{ partId: part._id, partNumber: part.partNumber, name: part.name, revision: part.revision, quantity: input.quantity }],
      currency: input.currency,
      deadline,
      timezone: zone,
      bidList: dedupe(input.supplierIds).map((supplierId) => ({ supplierId, addedBy: auth.userId, addedAt: now })),
      round: 1,
      createdBy: auth.userId,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    await ctx.c.rfqs.insertOne(doc, { session: tx.session });
    tx.audit({
      actor: actorOf(auth),
      action: 'rfq.created',
      entity: { type: 'rfq', id: hex(doc._id) },
      rfqId: hex(doc._id),
      data: { number: doc.number, partNumber: part.partNumber, currency: doc.currency, deadline, bidList: doc.bidList.map((b) => hex(b.supplierId)) },
    });
    tx.afterCommit(() => publishRfqUpdate(ctx, doc));
    return input.submit ? submitInTx(ctx, tx, auth, doc) : doc;
  });
  return getRfqDetail(ctx, rfq._id, auth.role);
}

export async function setBidList(ctx: AppContext, auth: AuthContext, rfqId: ObjectId, supplierIds: ObjectId[]) {
  await ctx.audit.transaction(async (tx) => {
    const rfq = await loadRfq(ctx, rfqId, tx);
    if (rfq.status !== 'draft') {
      throw conflict('BID_LIST_LOCKED', `The bid list can only be changed while the RFQ is a draft. It is "${rfq.status}"; revise it first.`);
    }
    await assertBidListEligible(ctx, supplierIds, tx);
    const now = ctx.clock.now();
    const before = new Map(rfq.bidList.map((b) => [hex(b.supplierId), b]));
    const next = dedupe(supplierIds).map((id) => before.get(hex(id)) ?? { supplierId: id, addedBy: auth.userId, addedAt: now });
    const nextIds = new Set(next.map((b) => hex(b.supplierId)));
    const result = await ctx.c.rfqs.updateOne(
      { _id: rfq._id, status: 'draft', version: rfq.version },
      { $set: { bidList: next, updatedAt: now }, $inc: { version: 1 } },
      { session: tx.session },
    );
    if (result.modifiedCount !== 1) throw conflict('CONCURRENT_UPDATE', 'The RFQ changed while you were working. Reload and try again.');
    tx.audit({
      actor: actorOf(auth),
      action: 'rfq.bid_list_changed',
      entity: { type: 'rfq', id: hex(rfq._id) },
      rfqId: hex(rfq._id),
      data: {
        added: [...nextIds].filter((id) => !before.has(id)),
        removed: [...before.keys()].filter((id) => !nextIds.has(id)),
      },
    });
    tx.afterCommit(() => ctx.events.publish({ type: 'rfq.updated', audience: staffOnly, rfqId: hex(rfq._id) }));
  });
  return getRfqDetail(ctx, rfqId, auth.role);
}

/* ------------------------------------------------------------------ approval of the bid list */

async function submitInTx(ctx: AppContext, tx: Tx, auth: AuthContext, rfq: RfqDoc): Promise<RfqDoc> {
  if (rfq.bidList.length === 0) throw unprocessable('BID_LIST_EMPTY', 'Add at least one supplier to the bid list before requesting approval.');
  const suppliers = await assertBidListEligible(ctx, rfq.bidList.map((b) => b.supplierId), tx);
  const now = ctx.clock.now();
  const approval: ApprovalDoc = {
    _id: new ObjectId(),
    type: 'bid_list',
    rfqId: rfq._id,
    status: 'pending',
    snapshot: {
      rfqNumber: rfq.number,
      suppliers: suppliers.map((s) => ({ id: hex(s._id), name: s.name, state: s.state })),
      deadline: rfq.deadline,
      currency: rfq.currency,
    },
    requestedBy: auth.userId,
    requestedAt: now,
    dueAt: addWorkingDays(now, ctx.config.APPROVAL_SLA_WORKING_DAYS, ctx.calendar),
  };
  await ctx.c.approvals.insertOne(approval, { session: tx.session });
  tx.audit({
    actor: actorOf(auth),
    action: 'approval.requested',
    entity: { type: 'approval', id: hex(approval._id) },
    rfqId: hex(rfq._id),
    data: { type: 'bid_list', rfqNumber: rfq.number, dueAt: approval.dueAt, suppliers: suppliers.map((s) => hex(s._id)) },
  });
  await notify(ctx, tx, { role: 'manager', type: 'approval_requested', rfqId: rfq._id, params: { rfqNumber: rfq.number, kind: 'bid_list' } });
  tx.afterCommit(() =>
    ctx.events.publish({ type: 'approval.updated', audience: staffOnly, rfqId: hex(rfq._id), approvalId: hex(approval._id) }),
  );
  return applyRfqTransition(ctx, tx, rfq, 'submit', { kind: 'buyer', actor: actorOf(auth) }, { data: { approvalId: hex(approval._id) } });
}

export async function submitBidList(ctx: AppContext, auth: AuthContext, rfqId: ObjectId) {
  await ctx.audit.transaction(async (tx) => submitInTx(ctx, tx, auth, await loadRfq(ctx, rfqId, tx)));
  return getRfqDetail(ctx, rfqId, auth.role);
}

/** Buyer pulls the RFQ back to draft. A pending approval is withdrawn; a granted one is void. */
export async function reviseRfq(ctx: AppContext, auth: AuthContext, rfqId: ObjectId) {
  await ctx.audit.transaction(async (tx) => {
    const rfq = await loadRfq(ctx, rfqId, tx);
    const updated = await applyRfqTransition(ctx, tx, rfq, 'revise', { kind: 'buyer', actor: actorOf(auth) });
    const withdrawn = await ctx.c.approvals.findOneAndUpdate(
      { rfqId: rfq._id, type: 'bid_list', status: 'pending' },
      { $set: { status: 'withdrawn', decidedAt: ctx.clock.now(), decidedBy: auth.userId } },
      { session: tx.session },
    );
    if (withdrawn) {
      tx.audit({
        actor: actorOf(auth),
        action: 'approval.withdrawn',
        entity: { type: 'approval', id: hex(withdrawn._id) },
        rfqId: hex(rfq._id),
        data: { type: 'bid_list', rfqNumber: rfq.number },
      });
      tx.afterCommit(() => ctx.events.publish({ type: 'approval.updated', audience: staffOnly, rfqId: hex(rfq._id) }));
    }
    return updated;
  });
  return getRfqDetail(ctx, rfqId, auth.role);
}

/** Called by the approvals service inside its transaction. */
export async function decideBidList(ctx: AppContext, tx: Tx, auth: AuthContext, approval: ApprovalDoc, approve: boolean): Promise<void> {
  const rfq = await loadRfq(ctx, approval.rfqId, tx);
  if (approve) await assertBidListEligible(ctx, rfq.bidList.map((b) => b.supplierId), tx);
  await applyRfqTransition(ctx, tx, rfq, approve ? 'approve' : 'reject', { kind: 'manager', actor: actorOf(auth) }, {
    data: { approvalId: hex(approval._id) },
  });
}

/* ------------------------------------------------------------------ send and close */

export async function sendRfq(ctx: AppContext, auth: AuthContext, rfqId: ObjectId) {
  await ctx.audit.transaction(async (tx) => {
    const rfq = await loadRfq(ctx, rfqId, tx);
    // Decide first: an RFQ that is not approved fails with the state machine's error, not a side effect.
    decideRfqTransition(rfq.status, 'send', transitionActorOf(auth));
    const now = ctx.clock.now();
    if (rfq.deadline.getTime() <= now.getTime()) {
      throw conflict('DEADLINE_PASSED', 'The response deadline has already passed. Revise the RFQ and set a new deadline.');
    }
    const suppliers = await assertBidListEligible(ctx, rfq.bidList.map((b) => b.supplierId), tx);

    const invitations: InvitationDoc[] = suppliers.map((s) => ({
      _id: new ObjectId(),
      rfqId: rfq._id,
      supplierId: s._id,
      invitedAt: now,
      latestVersion: 0,
    }));
    await ctx.c.invitations.insertMany(invitations, { session: tx.session });
    const sent = await applyRfqTransition(ctx, tx, rfq, 'send', { kind: 'buyer', actor: actorOf(auth) }, {
      set: { sentAt: now },
      data: { invited: suppliers.map((s) => hex(s._id)), deadline: rfq.deadline },
    });
    for (const supplier of suppliers) {
      tx.audit({
        actor: actorOf(auth),
        action: 'invitation.created',
        entity: { type: 'rfq', id: hex(rfq._id) },
        rfqId: hex(rfq._id),
        supplierId: hex(supplier._id),
        data: { rfqNumber: rfq.number, supplier: supplier.name },
      });
      await notify(ctx, tx, {
        supplierId: supplier._id,
        type: 'rfq_invitation',
        rfqId: rfq._id,
        params: { rfqNumber: rfq.number, title: rfq.title, deadline: rfq.deadline },
      });
    }
    return sent;
  });
  return getRfqDetail(ctx, rfqId, auth.role);
}

export async function closeRfq(
  ctx: AppContext,
  rfqId: ObjectId,
  by: { kind: 'buyer'; auth: AuthContext } | { kind: 'system' },
): Promise<RfqDoc> {
  return ctx.audit.transaction(async (tx) => {
    const rfq = await loadRfq(ctx, rfqId, tx);
    const actor = by.kind === 'buyer' ? actorOf(by.auth) : SYSTEM_ACTOR;
    const closed = await applyRfqTransition(ctx, tx, rfq, 'close', { kind: by.kind, actor }, {
      set: { closedAt: ctx.clock.now(), closedBy: by.kind === 'buyer' ? 'buyer' : 'deadline' },
      data: { closedBy: by.kind === 'buyer' ? 'buyer' : 'deadline', deadline: rfq.deadline },
    });
    for (const entry of rfq.bidList) {
      await notify(ctx, tx, { supplierId: entry.supplierId, type: 'rfq_closed', rfqId: rfq._id, params: { rfqNumber: rfq.number } });
    }
    return closed;
  });
}

/* ------------------------------------------------------------------ award transitions (used by services/awards.ts) */

export async function moveRfqForAward(
  ctx: AppContext,
  tx: Tx,
  rfqId: ObjectId,
  event: 'recommend_award' | 'approve_award' | 'reject_award',
  auth: AuthContext,
  data: Record<string, unknown>,
): Promise<RfqDoc> {
  const rfq = await loadRfq(ctx, rfqId, tx);
  return applyRfqTransition(ctx, tx, rfq, event, { kind: transitionActorOf(auth) as 'buyer' | 'manager', actor: actorOf(auth) }, { data });
}

/* ------------------------------------------------------------------ reads (staff) */

function summaryOf(rfq: RfqDoc, invitations: InvitationDoc[]) {
  return {
    id: hex(rfq._id),
    number: rfq.number,
    title: rfq.title,
    status: rfq.status,
    currency: rfq.currency,
    deadline: rfq.deadline,
    timezone: rfq.timezone,
    round: rfq.round,
    lines: rfq.lines.map((l) => ({ partId: hex(l.partId), partNumber: l.partNumber, name: l.name, revision: l.revision, quantity: l.quantity })),
    bidListCount: rfq.bidList.length,
    invited: invitations.length,
    quotesReceived: invitations.filter((i) => i.latestVersion > 0).length,
    createdAt: rfq.createdAt,
    sentAt: rfq.sentAt ?? null,
    reminderSentAt: rfq.reminderSentAt ?? null,
    closedAt: rfq.closedAt ?? null,
    closedBy: rfq.closedBy ?? null,
  };
}

export async function listRfqs(ctx: AppContext) {
  const rfqs = await ctx.c.rfqs.find({}).sort({ createdAt: -1 }).limit(200).toArray();
  const invitations = await ctx.c.invitations.find({ rfqId: { $in: rfqs.map((r) => r._id) } }).toArray();
  const byRfq = new Map<string, InvitationDoc[]>();
  for (const inv of invitations) {
    const key = hex(inv.rfqId);
    byRfq.set(key, [...(byRfq.get(key) ?? []), inv]);
  }
  return rfqs.map((rfq) => summaryOf(rfq, byRfq.get(hex(rfq._id)) ?? []));
}

export function approvalDto(approval: ApprovalDoc, now: Date) {
  return {
    id: hex(approval._id),
    type: approval.type,
    rfqId: hex(approval.rfqId),
    status: approval.status,
    snapshot: approval.snapshot,
    requestedAt: approval.requestedAt,
    dueAt: approval.dueAt,
    overdue: approval.status === 'pending' && approval.dueAt.getTime() <= now.getTime(),
    escalatedAt: approval.escalatedAt ?? null,
    decidedAt: approval.decidedAt ?? null,
    comment: approval.comment ?? null,
  };
}

export function awardDto(award: AwardDoc, names: Map<string, string>) {
  return {
    id: hex(award._id),
    status: award.status,
    rationale: award.rationale,
    recommendedAt: award.recommendedAt,
    decidedAt: award.decidedAt ?? null,
    allocations: award.allocations.map((a) => ({
      supplierId: hex(a.supplierId),
      supplierName: names.get(hex(a.supplierId)) ?? '',
      sharePct: a.sharePct,
      totalUnitPrice: a.totalUnitPrice,
    })),
  };
}

export async function getRfqDetail(ctx: AppContext, rfqId: ObjectId, viewerRole: Role) {
  const rfq = await loadRfq(ctx, rfqId);
  const [invitations, suppliers, approvals, award] = await Promise.all([
    ctx.c.invitations.find({ rfqId }).toArray(),
    ctx.c.suppliers.find({ _id: { $in: rfq.bidList.map((b) => b.supplierId) } }).toArray(),
    ctx.c.approvals.find({ rfqId }).sort({ requestedAt: -1 }).toArray(),
    ctx.c.awards.findOne({ rfqId }, { sort: { recommendedAt: -1 } }),
  ]);
  const byId = new Map(suppliers.map((s) => [hex(s._id), s]));
  const names = new Map(suppliers.map((s) => [hex(s._id), s.name]));
  const invitationBySupplier = new Map(invitations.map((i) => [hex(i.supplierId), i]));
  const now = ctx.clock.now();
  const actor = viewerRole === 'supplier' ? null : viewerRole;

  return {
    ...summaryOf(rfq, invitations),
    bidList: rfq.bidList.map((entry) => {
      const supplier = byId.get(hex(entry.supplierId));
      const invitation = invitationBySupplier.get(hex(entry.supplierId));
      return {
        supplierId: hex(entry.supplierId),
        name: supplier?.name ?? '',
        country: supplier?.country ?? '',
        state: supplier?.state ?? null,
        eligible: supplier ? isBidListEligible(supplier.state) : false,
        invitedAt: invitation?.invitedAt ?? null,
        latestVersion: invitation?.latestVersion ?? 0,
        outcome: invitation?.outcome ?? null,
      };
    }),
    approvals: approvals.map((a) => approvalDto(a, now)),
    award: award ? awardDto(award, names) : null,
    allowedEvents: actor ? allowedRfqEvents(rfq.status, actor) : [],
    isPastDeadline: rfq.deadline.getTime() <= now.getTime(),
  };
}

function dedupe(ids: ObjectId[]): ObjectId[] {
  return [...new Map(ids.map((id) => [hex(id), id])).values()];
}
