import { ObjectId } from 'mongodb';
import { actorOf, scopeOf, type AuthContext, type Scope } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { notFound, unprocessable } from '../errors.js';
import type { CommentDoc, PinAnchor } from '../types.js';
import { hex, staffAnd, supplierNames, tenantFilter } from './common.js';
import { requireInvitation } from './supplierPortal.js';

/**
 * Comments pinned to the 3D model. One thread per RFQ and supplier.
 *
 * The buyer sees each supplier's thread separately. A supplier sees only its own: the thread id in the
 * URL must be the supplier on the caller's account, and the query carries the tenant filter as well.
 */
function toCommentView(comment: CommentDoc, viewerId: ObjectId) {
  return {
    id: hex(comment._id),
    rfqId: hex(comment.rfqId),
    partId: hex(comment.partId),
    supplierId: hex(comment.supplierId),
    author: { name: comment.authorName, role: comment.authorRole, isMe: comment.authorId.equals(viewerId) },
    body: comment.body,
    anchor: comment.anchor ?? null,
    createdAt: comment.createdAt,
  };
}

/** Confirms the caller may use the thread (rfqId, supplierId) and returns the RFQ. */
async function requireThread(ctx: AppContext, scope: Scope, rfqId: ObjectId, supplierId: ObjectId) {
  if (scope.kind === 'supplier') {
    // Another supplier's thread id is answered exactly like a thread that does not exist.
    if (!scope.supplierId.equals(supplierId)) throw notFound('Thread');
    return (await requireInvitation(ctx, scope, rfqId)).rfq;
  }
  const invitation = await ctx.c.invitations.findOne({ rfqId, supplierId });
  const rfq = invitation ? await ctx.c.rfqs.findOne({ _id: rfqId }) : null;
  if (!rfq) throw notFound('Thread');
  return rfq;
}

export async function listThread(ctx: AppContext, auth: AuthContext, rfqId: ObjectId, supplierId: ObjectId) {
  const scope = scopeOf(auth);
  await requireThread(ctx, scope, rfqId, supplierId);
  const comments = await ctx.c.comments
    .find({ $and: [{ rfqId, supplierId }, tenantFilter(scope)] })
    .sort({ createdAt: 1 })
    .toArray();
  return comments.map((c) => toCommentView(c, auth.userId));
}

/** Staff only: one row per invited supplier, for the thread switcher. */
export async function listThreads(ctx: AppContext, rfqId: ObjectId) {
  const invitations = await ctx.c.invitations.find({ rfqId }).toArray();
  const names = await supplierNames(ctx, invitations.map((i) => i.supplierId));
  const counts = await ctx.c.comments
    .aggregate<{ _id: ObjectId; count: number; last: Date }>([
      { $match: { rfqId } },
      { $group: { _id: '$supplierId', count: { $sum: 1 }, last: { $max: '$createdAt' } } },
    ])
    .toArray();
  const countBySupplier = new Map(counts.map((c) => [hex(c._id), c]));
  return invitations
    .map((invitation) => {
      const id = hex(invitation.supplierId);
      return { supplierId: id, supplierName: names.get(id) ?? '', comments: countBySupplier.get(id)?.count ?? 0, lastCommentAt: countBySupplier.get(id)?.last ?? null };
    })
    .sort((a, b) => a.supplierName.localeCompare(b.supplierName));
}

export interface NewComment {
  partId: ObjectId;
  body: string;
  anchor?: PinAnchor;
}

export async function addComment(ctx: AppContext, auth: AuthContext, rfqId: ObjectId, supplierId: ObjectId, input: NewComment) {
  const scope = scopeOf(auth);
  const rfq = await requireThread(ctx, scope, rfqId, supplierId);
  if (!rfq.lines.some((line) => line.partId.equals(input.partId))) {
    throw unprocessable('PART_NOT_ON_RFQ', 'This part is not on the RFQ.');
  }
  const comment: CommentDoc = {
    _id: new ObjectId(),
    rfqId,
    partId: input.partId,
    // For a supplier this is always the id on their account: requireThread rejected anything else.
    supplierId: scope.kind === 'supplier' ? scope.supplierId : supplierId,
    authorId: auth.userId,
    authorName: auth.name,
    authorRole: auth.role,
    body: input.body.trim(),
    ...(input.anchor ? { anchor: input.anchor } : {}),
    createdAt: ctx.clock.now(),
  };
  await ctx.audit.transaction(async (tx) => {
    await ctx.c.comments.insertOne(comment, { session: tx.session });
    tx.audit({
      actor: actorOf(auth),
      action: 'comment.created',
      entity: { type: 'comment', id: hex(comment._id) },
      rfqId: hex(rfqId),
      supplierId: hex(comment.supplierId),
      data: { rfqNumber: rfq.number, pinned: Boolean(comment.anchor), node: comment.anchor?.nodePath ?? null },
    });
    tx.afterCommit(() =>
      ctx.events.publish({ type: 'comment.created', audience: staffAnd(comment.supplierId), rfqId: hex(rfqId), supplierId: hex(comment.supplierId) }),
    );
  });
  return toCommentView(comment, auth.userId);
}
