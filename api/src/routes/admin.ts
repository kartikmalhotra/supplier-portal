import { z } from 'zod';
import { actorOf } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { forbidden } from '../errors.js';
import { MANAGER, STAFF, type PolicyRouter } from '../http/policy.js';
import { parse } from '../http/validate.js';
import { resetDemoData } from '../seed/seed.js';
import { hex } from '../services/common.js';
import type { Scheduler } from '../services/scheduler.js';

const auditQuery = z.object({
  rfqId: z.string().regex(/^[0-9a-fA-F]{24}$/).optional(),
  supplierId: z.string().regex(/^[0-9a-fA-F]{24}$/).optional(),
  entityType: z.string().max(40).optional(),
  entityId: z.string().max(40).optional(),
  action: z.string().max(60).optional(),
  beforeSeq: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const advanceBody = z.union([
  z.object({ hours: z.number().positive().max(24 * 365) }),
  z.object({ to: z.coerce.date() }),
]);

export function registerAdminRoutes(r: PolicyRouter, ctx: AppContext, scheduler: Scheduler): void {
  /* ---- audit trail: read-only, manager only ---- */
  r.get('/audit', MANAGER, 'Audit entries, newest first', async (req, res) => {
    const q = parse(auditQuery, req.query);
    const filter = {
      ...(q.rfqId ? { rfqId: q.rfqId } : {}),
      ...(q.supplierId ? { supplierId: q.supplierId } : {}),
      ...(q.entityType ? { 'entity.type': q.entityType } : {}),
      ...(q.entityId ? { 'entity.id': q.entityId } : {}),
      ...(q.action ? { action: q.action } : {}),
      ...(q.beforeSeq ? { seq: { $lt: q.beforeSeq } } : {}),
    };
    const entries = await ctx.c.audit.find(filter).sort({ seq: -1 }).limit(q.limit).toArray();
    res.json({
      entries: entries.map((e) => ({
        id: hex(e._id),
        seq: e.seq,
        at: e.at,
        actor: e.actor,
        action: e.action,
        entity: e.entity,
        rfqId: e.rfqId ?? null,
        supplierId: e.supplierId ?? null,
        data: e.data,
        hash: e.hash,
        prevHash: e.prevHash,
      })),
      nextBeforeSeq: entries.length === q.limit ? (entries.at(-1)?.seq ?? null) : null,
    });
  });

  r.get('/audit/verify', MANAGER, 'Recompute the hash chain and report the first broken link', async (_req, res) => {
    res.json(await ctx.audit.verify());
  });

  /* ---- test aids: simulated clock and demo reset ---- */
  r.post('/dev/clock/advance', STAFF, 'Move the simulated clock forward and run the due jobs', async (req, res) => {
    const body = parse(advanceBody, req.body);
    const before = ctx.clock.now();
    const ms = 'hours' in body ? body.hours * 3_600_000 : body.to.getTime() - before.getTime();
    const now = await ctx.clock.advance(ms);
    // A clock change is itself recorded, so a trail that crosses a simulated deadline explains itself.
    await ctx.audit.transaction(async (tx) => {
      tx.audit({ actor: actorOf(req.auth), action: 'clock.advanced', entity: { type: 'clock', id: 'business' }, data: { from: before, to: now, offsetMs: ctx.clock.offset } });
    });
    const report = await scheduler.tick();
    ctx.events.publishToAll('clock.changed');
    res.json({ now, offsetMs: ctx.clock.offset, jobs: report });
  });

  r.post('/dev/clock/reset', STAFF, 'Return the simulated clock to wall time', async (req, res) => {
    const before = ctx.clock.now();
    const now = await ctx.clock.reset();
    await ctx.audit.transaction(async (tx) => {
      tx.audit({ actor: actorOf(req.auth), action: 'clock.reset', entity: { type: 'clock', id: 'business' }, data: { from: before, to: now } });
    });
    ctx.events.publishToAll('clock.changed');
    res.json({ now, offsetMs: 0 });
  });

  r.post('/dev/reset', STAFF, 'Wipe everything and seed the demo data again (demo mode only)', async (_req, res) => {
    if (!ctx.config.DEMO_MODE) throw forbidden('DEMO_MODE_OFF', 'Data reset is available in demo mode only.');
    await resetDemoData(ctx);
    ctx.events.publishToAll('data.reset');
    res.json({ ok: true });
  });
}
