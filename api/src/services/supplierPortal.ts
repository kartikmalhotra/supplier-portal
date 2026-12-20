import type { ObjectId } from 'mongodb';
import type { Scope } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { RFQ_VISIBLE_TO_SUPPLIERS } from '../domain/rfqStateMachine.js';
import { forbidden, notFound } from '../errors.js';
import type { InvitationDoc, PartDoc, RfqDoc } from '../types.js';
import { hex } from './common.js';

/**
 * Everything a supplier can read about RFQs goes through this module.
 *
 * The rule is one sentence: a supplier reaches an RFQ only through its own invitation. Every function
 * starts from `invitations` filtered by the supplier id on the caller's account, and the views are
 * built field by field from an allow-list, so the bid list, other invitations, approvals, the
 * comparison and the award never enter a supplier response.
 */

/** What a supplier sees as the RFQ's state. Derived from the clock, so it flips exactly at the deadline. */
function supplierState(rfq: RfqDoc, now: Date): 'open' | 'closed' {
  return rfq.status === 'sent' && now.getTime() < rfq.deadline.getTime() ? 'open' : 'closed';
}

function toSupplierRfqView(rfq: RfqDoc, invitation: InvitationDoc, now: Date) {
  return {
    id: hex(rfq._id),
    number: rfq.number,
    title: rfq.title,
    currency: rfq.currency,
    deadline: rfq.deadline,
    timezone: rfq.timezone,
    round: rfq.round,
    state: supplierState(rfq, now),
    lines: rfq.lines.map((l) => ({ partId: hex(l.partId), partNumber: l.partNumber, name: l.name, revision: l.revision, quantity: l.quantity })),
    invitedAt: invitation.invitedAt,
    reminderSentAt: invitation.reminderSentAt ?? null,
    latestVersion: invitation.latestVersion,
    /** The supplier's own result only. */
    outcome: invitation.outcome ?? null,
  };
}

export async function listInvitations(ctx: AppContext, scope: Scope) {
  if (scope.kind !== 'supplier') throw forbidden();
  const invitations = await ctx.c.invitations.find({ supplierId: scope.supplierId }).sort({ invitedAt: -1 }).toArray();
  const rfqs = await ctx.c.rfqs
    .find({ _id: { $in: invitations.map((i) => i.rfqId) }, status: { $in: [...RFQ_VISIBLE_TO_SUPPLIERS] } })
    .toArray();
  const rfqById = new Map(rfqs.map((r) => [hex(r._id), r]));
  const now = ctx.clock.now();
  return invitations.flatMap((invitation) => {
    const rfq = rfqById.get(hex(invitation.rfqId));
    return rfq ? [toSupplierRfqView(rfq, invitation, now)] : [];
  });
}

/**
 * Resolves an RFQ for a supplier, or throws 404. "Not invited" and "does not exist" are the same
 * answer on purpose: a supplier must not be able to probe which RFQ ids exist.
 */
export async function requireInvitation(ctx: AppContext, scope: Scope, rfqId: ObjectId): Promise<{ rfq: RfqDoc; invitation: InvitationDoc }> {
  if (scope.kind !== 'supplier') throw forbidden();
  const invitation = await ctx.c.invitations.findOne({ rfqId, supplierId: scope.supplierId });
  const rfq = invitation ? await ctx.c.rfqs.findOne({ _id: rfqId, status: { $in: [...RFQ_VISIBLE_TO_SUPPLIERS] } }) : null;
  if (!invitation || !rfq) throw notFound('RFQ');
  return { rfq, invitation };
}

export async function getInvitation(ctx: AppContext, scope: Scope, rfqId: ObjectId) {
  const { rfq, invitation } = await requireInvitation(ctx, scope, rfqId);
  return toSupplierRfqView(rfq, invitation, ctx.clock.now());
}

/* ------------------------------------------------------------------ parts and models */

function toPartView(part: PartDoc) {
  return {
    id: hex(part._id),
    partNumber: part.partNumber,
    name: part.name,
    revision: part.revision,
    commodity: part.commodity,
    description: part.description,
    material: part.material,
    annualVolume: part.annualVolume,
    model: {
      version: part.model.version,
      lods: {
        preview: part.model.lods.preview ? { bytes: part.model.lods.preview.bytes, triangles: part.model.lods.preview.triangles } : null,
        full: { bytes: part.model.lods.full.bytes, triangles: part.model.lods.full.triangles },
      },
      source: part.model.source,
    },
  };
}

/**
 * A part drawing is the buyer's intellectual property. Staff can open any part; a supplier can open
 * a part only if it is on an RFQ that supplier was invited to.
 */
export async function requirePart(ctx: AppContext, scope: Scope, partId: ObjectId): Promise<PartDoc> {
  const part = await ctx.c.parts.findOne({ _id: partId });
  if (!part) throw notFound('Part');
  if (scope.kind === 'staff') return part;
  const invitedTo = await ctx.c.invitations.find({ supplierId: scope.supplierId }, { projection: { rfqId: 1 } }).toArray();
  const onInvitedRfq = await ctx.c.rfqs.findOne(
    { _id: { $in: invitedTo.map((i) => i.rfqId) }, status: { $in: [...RFQ_VISIBLE_TO_SUPPLIERS] }, 'lines.partId': partId },
    { projection: { _id: 1 } },
  );
  if (!onInvitedRfq) throw notFound('Part');
  return part;
}

export async function getPart(ctx: AppContext, scope: Scope, partId: ObjectId) {
  return toPartView(await requirePart(ctx, scope, partId));
}

export async function listParts(ctx: AppContext) {
  const parts = await ctx.c.parts.find({}).sort({ partNumber: 1 }).toArray();
  return parts.map(toPartView);
}
