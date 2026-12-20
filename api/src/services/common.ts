import type { ClientSession, ObjectId } from 'mongodb';
import type { Scope } from '../auth/context.js';
import type { AppContext } from '../context.js';
import type { Audience } from '../events.js';

/** Gapless counter, incremented inside the caller's transaction. */
export async function nextCounter(ctx: AppContext, key: string, session: ClientSession): Promise<number> {
  const doc = await ctx.c.counters.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', session },
  );
  if (!doc) throw new Error(`Counter ${key} could not be incremented`);
  return doc.seq;
}

/**
 * The tenant filter. For a supplier it pins `supplierId` to the id on their account; for staff it is empty.
 * Callers combine it with $and, so no other condition in the query can widen or replace it.
 */
export function tenantFilter(scope: Scope): { supplierId?: ObjectId } {
  return scope.kind === 'supplier' ? { supplierId: scope.supplierId } : {};
}

export const hex = (id: ObjectId): string => id.toHexString();

export const staffOnly: Audience = { staff: true, supplierIds: [] };

export function staffAnd(...supplierIds: ObjectId[]): Audience {
  return { staff: true, supplierIds: supplierIds.map(hex) };
}

export async function supplierNames(ctx: AppContext, ids: ObjectId[]): Promise<Map<string, string>> {
  const docs = await ctx.c.suppliers.find({ _id: { $in: ids } }, { projection: { name: 1 } }).toArray();
  return new Map(docs.map((d) => [hex(d._id), d.name]));
}
