import type { AppContext } from '../context.js';
import { AppError } from '../errors.js';
import { escalateOverdueApprovals } from './approvals.js';
import { SYSTEM_ACTOR } from './audit.js';
import { hex } from './common.js';
import { ExtractionRunner } from './extraction.js';
import { notify } from './notifications.js';
import { closeRfq } from './rfqs.js';

/**
 * Background work, driven by polling MongoDB against the business clock.
 *
 * Each job is "find what is due, then claim it with a conditional update". Running a job twice, or
 * from two processes at once, changes nothing the second time. That is why there is no job table
 * and no broker: the due date is a field on the record, and the claim is a field too.
 *
 * The scheduler is not what enforces a deadline. A late upload is refused by the request itself
 * (services/quotes.ts). The job only flips the status and tells people.
 */
export interface TickReport {
  at: Date;
  remindersSent: number;
  rfqsClosed: number;
  approvalsEscalated: number;
}

export class Scheduler {
  readonly extraction: ExtractionRunner;
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<TickReport> | null = null;

  constructor(private readonly ctx: AppContext) {
    this.extraction = new ExtractionRunner(ctx);
    ctx.kickJobs = () => void this.extraction.pump().catch((err) => ctx.log.error({ err }, 'extraction run failed'));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => this.ctx.log.error({ err }, 'scheduler tick failed'));
    }, this.ctx.config.SCHEDULER_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.ticking?.catch(() => undefined);
    await this.extraction.pump().catch(() => undefined);
  }

  /** One pass over everything that is due. Overlapping calls share the pass in flight. */
  tick(): Promise<TickReport> {
    this.ticking ??= this.run().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async run(): Promise<TickReport> {
    const { ctx } = this;
    await ctx.clock.load();
    const report: TickReport = {
      at: ctx.clock.now(),
      remindersSent: await sendDueReminders(ctx),
      rfqsClosed: await closeDueRfqs(ctx),
      approvalsEscalated: await escalateOverdueApprovals(ctx),
    };
    ctx.kickJobs();
    if (report.remindersSent + report.rfqsClosed + report.approvalsEscalated > 0) ctx.log.info(report, 'scheduler tick');
    return report;
  }
}

/** One reminder per RFQ, sent when the deadline is within REMINDER_HOURS_BEFORE and still ahead. */
export async function sendDueReminders(ctx: AppContext): Promise<number> {
  const now = ctx.clock.now();
  const horizon = new Date(now.getTime() + ctx.config.REMINDER_HOURS_BEFORE * 3_600_000);
  const due = await ctx.c.rfqs
    .find({ status: 'sent', deadline: { $gt: now, $lte: horizon }, reminderSentAt: { $exists: false } })
    .toArray();
  let sent = 0;
  for (const rfq of due) {
    const didSend = await ctx.audit.transaction(async (tx) => {
      const claimed = await ctx.c.rfqs.updateOne(
        { _id: rfq._id, status: 'sent', reminderSentAt: { $exists: false } },
        { $set: { reminderSentAt: now } },
        { session: tx.session },
      );
      if (claimed.modifiedCount !== 1) return false;
      const invitations = await ctx.c.invitations.find({ rfqId: rfq._id }, { session: tx.session }).toArray();
      for (const invitation of invitations) {
        await ctx.c.invitations.updateOne({ _id: invitation._id }, { $set: { reminderSentAt: now } }, { session: tx.session });
        await notify(ctx, tx, {
          supplierId: invitation.supplierId,
          type: 'rfq_reminder',
          rfqId: rfq._id,
          params: { rfqNumber: rfq.number, deadline: rfq.deadline, hasQuote: invitation.latestVersion > 0 },
        });
      }
      tx.audit({
        actor: SYSTEM_ACTOR,
        action: 'rfq.reminder_sent',
        entity: { type: 'rfq', id: hex(rfq._id) },
        rfqId: hex(rfq._id),
        data: {
          rfqNumber: rfq.number,
          deadline: rfq.deadline,
          recipients: invitations.map((i) => hex(i.supplierId)),
          withoutQuote: invitations.filter((i) => i.latestVersion === 0).map((i) => hex(i.supplierId)),
        },
      });
      tx.afterCommit(() =>
        ctx.events.publish({
          type: 'rfq.updated',
          audience: { staff: true, supplierIds: invitations.map((i) => hex(i.supplierId)) },
          rfqId: hex(rfq._id),
        }),
      );
      return true;
    });
    if (didSend) sent += 1;
  }
  return sent;
}

/** Closes every sent RFQ whose deadline has passed. */
export async function closeDueRfqs(ctx: AppContext): Promise<number> {
  const due = await ctx.c.rfqs.find({ status: 'sent', deadline: { $lte: ctx.clock.now() } }, { projection: { _id: 1 } }).toArray();
  let closed = 0;
  for (const { _id } of due) {
    try {
      await closeRfq(ctx, _id, { kind: 'system' });
      closed += 1;
    } catch (err) {
      // Another process, or the buyer, closed it first. That is the outcome we wanted.
      if (err instanceof AppError && (err.code === 'ILLEGAL_TRANSITION' || err.code === 'CONCURRENT_UPDATE')) continue;
      throw err;
    }
  }
  return closed;
}
