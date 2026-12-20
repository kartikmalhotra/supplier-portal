import type { ObjectId } from 'mongodb';
import { actorOf, transitionActorOf, type AuthContext } from '../auth/context.js';
import type { AppContext } from '../context.js';
import {
  allowedSupplierEvents,
  decideSupplierTransition,
  isBidListEligible,
  type SupplierEvent,
  type TransitionActor,
} from '../domain/supplierStateMachine.js';
import { conflict, notFound } from '../errors.js';
import type { AuditActor, Role, SupplierDoc } from '../types.js';
import type { Tx } from './audit.js';
import { hex, nextCounter, staffAnd } from './common.js';

export function toSupplierDto(supplier: SupplierDoc, viewerRole: Role) {
  return {
    id: hex(supplier._id),
    name: supplier.name,
    country: supplier.country,
    state: supplier.state,
    blockedFrom: supplier.blockedFrom ?? null,
    commodities: supplier.commodities,
    sites: supplier.sites,
    bidListEligible: isBidListEligible(supplier.state),
    /** What this viewer may do next. The API still decides; this only drives which buttons show. */
    allowedEvents: allowedSupplierEvents(supplier.state, viewerRole),
    updatedAt: supplier.updatedAt,
  };
}

export async function listSuppliers(ctx: AppContext, viewerRole: Role) {
  const docs = await ctx.c.suppliers.find({}).sort({ name: 1 }).toArray();
  return docs.map((s) => toSupplierDto(s, viewerRole));
}

/**
 * The only code path that writes `supplier.state`.
 *
 * It reads the supplier inside the transaction, asks the pure state machine for a decision, and then
 * updates with a filter on the state and version it read. If anything changed in between, the update
 * matches nothing and the whole transaction, audit entry included, is rolled back.
 */
export async function applySupplierTransition(
  ctx: AppContext,
  tx: Tx,
  supplierId: ObjectId,
  event: SupplierEvent,
  by: { kind: TransitionActor; actor: AuditActor },
  details: { reason?: string; rfqId?: ObjectId } = {},
): Promise<SupplierDoc> {
  const { session } = tx;
  const supplier = await ctx.c.suppliers.findOne({ _id: supplierId }, { session });
  if (!supplier) throw notFound('Supplier');

  const decision = decideSupplierTransition(supplier.state, event, by.kind, supplier.blockedFrom);
  const now = ctx.clock.now();
  const sites = event === 'approve' ? await issueSiteCodes(ctx, tx, supplier) : supplier.sites;

  const updated = await ctx.c.suppliers.findOneAndUpdate(
    { _id: supplierId, state: supplier.state, version: supplier.version },
    {
      $set: { state: decision.to, updatedAt: now, sites, ...(event === 'block' ? { blockedFrom: supplier.state } : {}) },
      ...(event === 'unblock' ? { $unset: { blockedFrom: '' } } : {}),
      $inc: { version: 1 },
    },
    { session, returnDocument: 'after' },
  );
  if (!updated) throw conflict('CONCURRENT_UPDATE', 'The supplier changed while you were working. Reload and try again.');

  tx.audit({
    actor: by.actor,
    action: 'supplier.state_changed',
    entity: { type: 'supplier', id: hex(supplierId) },
    supplierId: hex(supplierId),
    ...(details.rfqId ? { rfqId: hex(details.rfqId) } : {}),
    data: {
      from: decision.from,
      to: decision.to,
      event,
      ...(details.reason ? { reason: details.reason } : {}),
      ...(event === 'approve' ? { siteCodes: sites.map((s) => s.code) } : {}),
    },
  });
  tx.afterCommit(() =>
    ctx.events.publish({ type: 'supplier.updated', audience: staffAnd(supplierId), supplierId: hex(supplierId) }),
  );
  return updated;
}

/** On approval the portal issues one supplier code per site. */
async function issueSiteCodes(ctx: AppContext, tx: Tx, supplier: SupplierDoc) {
  if (supplier.sites.every((site) => site.code)) return supplier.sites;
  const number = 10_000 + (await nextCounter(ctx, 'supplierCode', tx.session));
  return supplier.sites.map((site, index) => ({
    ...site,
    code: site.code ?? `S${number}-${String(index + 1).padStart(2, '0')}`,
  }));
}

export async function transitionSupplier(
  ctx: AppContext,
  auth: AuthContext,
  supplierId: ObjectId,
  event: SupplierEvent,
  reason?: string,
) {
  const updated = await ctx.audit.transaction((tx) =>
    applySupplierTransition(ctx, tx, supplierId, event, { kind: transitionActorOf(auth), actor: actorOf(auth) }, { reason }),
  );
  return toSupplierDto(updated, auth.role);
}
