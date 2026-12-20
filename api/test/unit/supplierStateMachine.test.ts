import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors.js';
import {
  allowedSupplierEvents,
  decideSupplierTransition,
  isBidListEligible,
  SUPPLIER_EVENTS,
  SUPPLIER_STATES,
  type SupplierEvent,
  type SupplierState,
  type TransitionActor,
} from '../../src/domain/supplierStateMachine.js';

/**
 * The specification, written out independently of the implementation's table.
 * Every (state, event, actor) triple that is not listed here must be rejected.
 */
const LEGAL: { from: SupplierState; event: SupplierEvent; actor: TransitionActor; to: SupplierState; blockedFrom?: SupplierState }[] = [
  { from: 'candidate', event: 'approve', actor: 'manager', to: 'approved' },
  { from: 'approved', event: 'award', actor: 'system', to: 'active' },
  { from: 'candidate', event: 'block', actor: 'manager', to: 'blocked' },
  { from: 'approved', event: 'block', actor: 'manager', to: 'blocked' },
  { from: 'active', event: 'block', actor: 'manager', to: 'blocked' },
  { from: 'blocked', event: 'unblock', actor: 'manager', to: 'candidate', blockedFrom: 'candidate' },
  { from: 'blocked', event: 'unblock', actor: 'manager', to: 'approved', blockedFrom: 'approved' },
  { from: 'blocked', event: 'unblock', actor: 'manager', to: 'active', blockedFrom: 'active' },
];

const ACTORS: TransitionActor[] = ['manager', 'buyer', 'supplier', 'system'];

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
}

describe('supplier state machine', () => {
  it.each(LEGAL)('$from --$event by $actor--> $to', ({ from, event, actor, to, blockedFrom }) => {
    expect(decideSupplierTransition(from, event, actor, blockedFrom)).toEqual({ from, to, event });
  });

  it('rejects every state, event and actor combination that the specification does not list', () => {
    let checked = 0;
    for (const from of SUPPLIER_STATES) {
      for (const event of SUPPLIER_EVENTS) {
        for (const actor of ACTORS) {
          const legal = LEGAL.some((l) => l.from === from && l.event === event && l.actor === actor);
          if (legal) continue;
          const code = codeOf(() => decideSupplierTransition(from, event, actor, 'approved'));
          expect(code, `${from} + ${event} by ${actor}`).toMatch(/^(ILLEGAL_TRANSITION|TRANSITION_NOT_PERMITTED)$/);
          checked += 1;
        }
      }
    }
    // 4 states x 4 events x 4 actors = 64 triples, 6 of them legal.
    expect(checked).toBe(64 - 6);
  });

  it('distinguishes "not from this state" (409) from "not by this actor" (403)', () => {
    const illegal = (() => {
      try {
        decideSupplierTransition('candidate', 'award', 'system');
      } catch (err) {
        return err as AppError;
      }
    })();
    expect(illegal).toMatchObject({ status: 409, code: 'ILLEGAL_TRANSITION' });
    expect(illegal?.message).toContain('"candidate" cannot "award"');
    expect(illegal?.details).toMatchObject({ allowed: ['approve', 'block'] });

    const notPermitted = (() => {
      try {
        decideSupplierTransition('candidate', 'approve', 'buyer');
      } catch (err) {
        return err as AppError;
      }
    })();
    expect(notPermitted).toMatchObject({ status: 403, code: 'TRANSITION_NOT_PERMITTED' });
  });

  it('never lets a supplier skip Approved on the way to Active', () => {
    for (const actor of ACTORS) {
      expect(codeOf(() => decideSupplierTransition('candidate', 'award', actor))).toBe('ILLEGAL_TRANSITION');
    }
  });

  it('has no way out of Blocked except unblock, and unblock needs the recorded previous state', () => {
    for (const event of SUPPLIER_EVENTS.filter((e) => e !== 'unblock')) {
      expect(codeOf(() => decideSupplierTransition('blocked', event, 'manager', 'approved'))).toBe('ILLEGAL_TRANSITION');
    }
    expect(codeOf(() => decideSupplierTransition('blocked', 'unblock', 'manager'))).toBe('ILLEGAL_TRANSITION');
    expect(codeOf(() => decideSupplierTransition('blocked', 'unblock', 'manager', 'blocked'))).toBe('ILLEGAL_TRANSITION');
  });

  it('makes only Approved and Active suppliers eligible for a bid list', () => {
    expect(SUPPLIER_STATES.filter(isBidListEligible)).toEqual(['approved', 'active']);
  });

  it('lists the events an actor may fire, for the user interface', () => {
    expect(allowedSupplierEvents('candidate', 'manager')).toEqual(['approve', 'block']);
    expect(allowedSupplierEvents('candidate', 'buyer')).toEqual([]);
    expect(allowedSupplierEvents('approved', 'manager')).toEqual(['block']);
    expect(allowedSupplierEvents('blocked', 'manager')).toEqual(['unblock']);
  });
});
