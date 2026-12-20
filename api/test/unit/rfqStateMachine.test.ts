import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors.js';
import { allowedRfqEvents, decideRfqTransition, RFQ_EVENTS, RFQ_STATUSES, type RfqEvent, type RfqStatus } from '../../src/domain/rfqStateMachine.js';
import type { TransitionActor } from '../../src/domain/supplierStateMachine.js';

const LEGAL: { from: RfqStatus; event: RfqEvent; actor: TransitionActor; to: RfqStatus }[] = [
  { from: 'draft', event: 'submit', actor: 'buyer', to: 'pending_approval' },
  { from: 'pending_approval', event: 'approve', actor: 'manager', to: 'approved' },
  { from: 'pending_approval', event: 'reject', actor: 'manager', to: 'draft' },
  { from: 'pending_approval', event: 'revise', actor: 'buyer', to: 'draft' },
  { from: 'approved', event: 'send', actor: 'buyer', to: 'sent' },
  { from: 'approved', event: 'revise', actor: 'buyer', to: 'draft' },
  { from: 'sent', event: 'close', actor: 'system', to: 'closed' },
  { from: 'sent', event: 'close', actor: 'buyer', to: 'closed' },
  { from: 'closed', event: 'recommend_award', actor: 'buyer', to: 'award_pending' },
  { from: 'award_pending', event: 'approve_award', actor: 'manager', to: 'awarded' },
  { from: 'award_pending', event: 'reject_award', actor: 'manager', to: 'closed' },
];

const ACTORS: TransitionActor[] = ['manager', 'buyer', 'supplier', 'system'];

describe('RFQ state machine', () => {
  it.each(LEGAL)('$from --$event by $actor--> $to', ({ from, event, actor, to }) => {
    expect(decideRfqTransition(from, event, actor)).toBe(to);
  });

  it('rejects every status, event and actor combination that the specification does not list', () => {
    let rejected = 0;
    for (const from of RFQ_STATUSES) {
      for (const event of RFQ_EVENTS) {
        for (const actor of ACTORS) {
          if (LEGAL.some((l) => l.from === from && l.event === event && l.actor === actor)) continue;
          expect(() => decideRfqTransition(from, event, actor), `${from} + ${event} by ${actor}`).toThrow(AppError);
          rejected += 1;
        }
      }
    }
    expect(rejected).toBe(RFQ_STATUSES.length * RFQ_EVENTS.length * ACTORS.length - LEGAL.length);
  });

  it('cannot be sent without passing through approval', () => {
    for (const from of ['draft', 'pending_approval'] as const) {
      expect(() => decideRfqTransition(from, 'send', 'buyer')).toThrow(/cannot "send"/);
    }
  });

  it('never lets a supplier move an RFQ, and never lets the buyer approve', () => {
    for (const status of RFQ_STATUSES) expect(allowedRfqEvents(status, 'supplier')).toEqual([]);
    expect(allowedRfqEvents('pending_approval', 'buyer')).toEqual(['revise']);
    expect(allowedRfqEvents('award_pending', 'buyer')).toEqual([]);
  });

  it('treats Awarded as final', () => {
    for (const actor of ACTORS) expect(allowedRfqEvents('awarded', actor)).toEqual([]);
  });
});
