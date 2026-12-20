import { AppError } from '../errors.js';
import type { TransitionActor } from './supplierStateMachine.js';

/**
 * RFQ life cycle. Pure: no database, no clock.
 *
 *   draft --submit--> pending_approval --approve--> approved --send--> sent --close--> closed
 *     ^                  | reject / revise             | revise                          |
 *     +------------------+-----------------------------+                    recommend_award
 *                                                                                        v
 *                                   awarded <--approve_award-- award_pending --reject_award--> closed
 */
export const RFQ_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'sent',
  'closed',
  'award_pending',
  'awarded',
] as const;
export type RfqStatus = (typeof RFQ_STATUSES)[number];

export const RFQ_EVENTS = [
  'submit',
  'approve',
  'reject',
  'revise',
  'send',
  'close',
  'recommend_award',
  'approve_award',
  'reject_award',
] as const;
export type RfqEvent = (typeof RFQ_EVENTS)[number];

interface Rule {
  to: RfqStatus;
  by: readonly TransitionActor[];
}

const TABLE: Record<RfqStatus, Partial<Record<RfqEvent, Rule>>> = {
  draft: {
    submit: { to: 'pending_approval', by: ['buyer'] },
  },
  pending_approval: {
    approve: { to: 'approved', by: ['manager'] },
    reject: { to: 'draft', by: ['manager'] },
    revise: { to: 'draft', by: ['buyer'] },
  },
  approved: {
    send: { to: 'sent', by: ['buyer'] },
    revise: { to: 'draft', by: ['buyer'] },
  },
  sent: {
    close: { to: 'closed', by: ['system', 'buyer'] },
  },
  closed: {
    recommend_award: { to: 'award_pending', by: ['buyer'] },
  },
  award_pending: {
    approve_award: { to: 'awarded', by: ['manager'] },
    reject_award: { to: 'closed', by: ['manager'] },
  },
  awarded: {},
};

export function allowedRfqEvents(status: RfqStatus, actor: TransitionActor): RfqEvent[] {
  const rules = TABLE[status];
  return RFQ_EVENTS.filter((event) => rules[event]?.by.includes(actor));
}

export function decideRfqTransition(current: RfqStatus, event: RfqEvent, actor: TransitionActor): RfqStatus {
  const rule = TABLE[current][event];
  if (!rule) {
    const legal = RFQ_EVENTS.filter((e) => TABLE[current][e]);
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `An RFQ in status "${current}" cannot "${event}". Allowed from "${current}": ${legal.join(', ') || 'none'}.`,
      { status: current, event, allowed: legal },
    );
  }
  if (!rule.by.includes(actor)) {
    throw new AppError(403, 'TRANSITION_NOT_PERMITTED', `"${event}" on an RFQ is reserved for: ${rule.by.join(', ')}.`, {
      status: current,
      event,
      allowedActors: [...rule.by],
    });
  }
  return rule.to;
}

/** A supplier may upload or revise a quote only while the RFQ is in this status and before its deadline. */
export const RFQ_OPEN_FOR_QUOTES: RfqStatus = 'sent';

/** Statuses in which invited suppliers can see the RFQ at all. */
export const RFQ_VISIBLE_TO_SUPPLIERS: readonly RfqStatus[] = ['sent', 'closed', 'award_pending', 'awarded'];
