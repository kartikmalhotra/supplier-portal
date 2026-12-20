import type { ObjectId } from 'mongodb';
import type { TransitionActor } from '../domain/supplierStateMachine.js';
import type { AuditActor, Locale, Role } from '../types.js';

/** Who is calling. Built from the database on every request; see http/authenticate.ts. */
export interface AuthContext {
  userId: ObjectId;
  email: string;
  name: string;
  role: Role;
  locale: Locale;
  /** Present for supplier users, and only for them. */
  supplierId?: ObjectId;
}

/**
 * The data boundary of a caller. Services that touch supplier-owned collections take a Scope, never a
 * supplier id from the request: for a supplier the only id in play is the one on their account.
 */
export type Scope =
  | { kind: 'staff'; role: 'buyer' | 'manager'; userId: ObjectId }
  | { kind: 'supplier'; supplierId: ObjectId; userId: ObjectId };

export function scopeOf(auth: AuthContext): Scope {
  if (auth.role === 'supplier') {
    // A supplier user without a supplier is a data error; fail closed.
    if (!auth.supplierId) throw new Error(`Supplier user ${auth.userId.toHexString()} has no supplier`);
    return { kind: 'supplier', supplierId: auth.supplierId, userId: auth.userId };
  }
  return { kind: 'staff', role: auth.role, userId: auth.userId };
}

export function actorOf(auth: AuthContext): AuditActor {
  return {
    kind: 'user',
    userId: auth.userId.toHexString(),
    name: auth.name,
    role: auth.role,
    ...(auth.supplierId ? { supplierId: auth.supplierId.toHexString() } : {}),
  };
}

export function transitionActorOf(auth: AuthContext): TransitionActor {
  return auth.role;
}
