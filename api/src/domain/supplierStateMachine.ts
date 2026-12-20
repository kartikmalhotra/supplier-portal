import { AppError } from '../errors.js';

/**
 * Supplier state machine. Pure: no database, no clock.
 *
 *   candidate --approve--> approved --award--> active
 *        \                    |                  |
 *         +------ block ------+------ block -----+--> blocked --unblock--> (state before the block)
 *
 * Every write of `supplier.state` goes through `decideSupplierTransition`; see services/suppliers.ts.
 */
export const SUPPLIER_STATES = ['candidate', 'approved', 'active', 'blocked'] as const;
export type SupplierState = (typeof SUPPLIER_STATES)[number];

export const SUPPLIER_EVENTS = ['approve', 'award', 'block', 'unblock'] as const;
export type SupplierEvent = (typeof SUPPLIER_EVENTS)[number];

/** Who may fire an event. `system` is the award approval, which runs inside the API. */
export type TransitionActor = 'manager' | 'buyer' | 'supplier' | 'system';

interface Rule {
  to: SupplierState | 'previous';
  by: readonly TransitionActor[];
}

const TABLE: Record<SupplierState, Partial<Record<SupplierEvent, Rule>>> = {
  candidate: {
    approve: { to: 'approved', by: ['manager'] },
    block: { to: 'blocked', by: ['manager'] },
  },
  approved: {
    award: { to: 'active', by: ['system'] },
    block: { to: 'blocked', by: ['manager'] },
  },
  active: {
    block: { to: 'blocked', by: ['manager'] },
  },
  blocked: {
    unblock: { to: 'previous', by: ['manager'] },
  },
};

/** States that may be placed on a bid list and receive RFQs. */
export const BID_LIST_ELIGIBLE: readonly SupplierState[] = ['approved', 'active'];

export function isBidListEligible(state: SupplierState): boolean {
  return BID_LIST_ELIGIBLE.includes(state);
}

export function allowedSupplierEvents(state: SupplierState, actor: TransitionActor): SupplierEvent[] {
  const rules = TABLE[state];
  return SUPPLIER_EVENTS.filter((event) => rules[event]?.by.includes(actor));
}

export interface TransitionDecision {
  from: SupplierState;
  to: SupplierState;
  event: SupplierEvent;
}

/**
 * Returns the target state, or throws:
 *  - 409 ILLEGAL_TRANSITION when the event is not defined for the current state;
 *  - 403 TRANSITION_NOT_PERMITTED when it is defined but not for this actor.
 *
 * `blockedFrom` is the state the supplier was in when it was blocked; unblock returns to it.
 */
export function decideSupplierTransition(
  current: SupplierState,
  event: SupplierEvent,
  actor: TransitionActor,
  blockedFrom?: SupplierState,
): TransitionDecision {
  const rule = TABLE[current][event];
  if (!rule) {
    const legal = SUPPLIER_EVENTS.filter((e) => TABLE[current][e]);
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `A supplier in state "${current}" cannot "${event}". Allowed from "${current}": ${legal.join(', ') || 'none'}.`,
      { state: current, event, allowed: legal },
    );
  }
  if (!rule.by.includes(actor)) {
    throw new AppError(
      403,
      'TRANSITION_NOT_PERMITTED',
      `"${event}" on a supplier is reserved for: ${rule.by.join(', ')}.`,
      { state: current, event, allowedActors: [...rule.by] },
    );
  }
  if (rule.to === 'previous') {
    if (!blockedFrom || blockedFrom === 'blocked') {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'The state before the block is not recorded, so it cannot be restored.', {
        state: current,
        event,
      });
    }
    return { from: current, to: blockedFrom, event };
  }
  return { from: current, to: rule.to, event };
}
