import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertOpenAtArrival } from '../../src/services/quotes.js';
import { createWorld, id, sendRfqTo, type World } from '../helpers.js';

const HOUR = 3_600_000;

/**
 * Deadlines against the simulated clock: the 24-hour reminder, closing at the deadline, and the rule
 * that the request, not the background job, is what refuses a late quote.
 */
describe('RFQ deadline, reminder and closing', () => {
  let world: World;
  let rfqId: string;
  let deadline: Date;

  beforeAll(async () => {
    world = await createWorld();
    deadline = new Date(world.ctx.clock.now().getTime() + 72 * HOUR);
    rfqId = await sendRfqTo(world, ['alpha', 'bravo'], { deadline });
    // Bravo has already quoted; Alpha has not.
    await world.as('bravo').upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(202);
  });
  afterAll(() => world.close());

  const advance = (hours: number) => world.as('buyer').post('/api/dev/clock/advance', { hours }).expect(200);
  const notificationsFor = (who: 'alpha' | 'bravo') => world.as(who).get('/api/notifications').expect(200);

  it('does nothing while the deadline is more than 24 hours away', async () => {
    const res = await advance(47); // 25 hours to go
    expect(res.body.jobs).toMatchObject({ remindersSent: 0, rfqsClosed: 0 });
    expect((await notificationsFor('alpha')).body.map((n: { type: string }) => n.type)).toEqual(['rfq_invitation']);
  });

  it('sends one reminder to every invited supplier once 24 hours remain', async () => {
    const res = await advance(2); // 23 hours to go
    expect(res.body.jobs).toMatchObject({ remindersSent: 1, rfqsClosed: 0 });

    const alpha = (await notificationsFor('alpha')).body;
    const bravo = (await notificationsFor('bravo')).body;
    expect(alpha[0]).toMatchObject({ type: 'rfq_reminder', rfqId, params: { hasQuote: false } });
    expect(bravo[0]).toMatchObject({ type: 'rfq_reminder', rfqId, params: { hasQuote: true } });
    expect(new Date(alpha[0].params.deadline).getTime()).toBe(deadline.getTime());

    const audit = await world.as('manager').get(`/api/audit?rfqId=${rfqId}&action=rfq.reminder_sent`).expect(200);
    expect(audit.body.entries).toHaveLength(1);
    expect(audit.body.entries[0]).toMatchObject({
      actor: { kind: 'system' },
      data: { withoutQuote: [id(world.suppliers.alpha)] },
    });
    expect(audit.body.entries[0].data.recipients.sort()).toEqual([id(world.suppliers.alpha), id(world.suppliers.bravo)].sort());
  });

  it('does not send the reminder twice, however often the job runs', async () => {
    await world.scheduler.tick();
    await world.scheduler.tick();
    await advance(1);
    expect((await notificationsFor('alpha')).body.filter((n: { type: string }) => n.type === 'rfq_reminder')).toHaveLength(1);
    expect((await world.as('buyer').get(`/api/rfqs/${rfqId}`).expect(200)).body.reminderSentAt).not.toBeNull();
  });

  it('still accepts a quote one hour before the deadline', async () => {
    await advance(21); // 1 hour to go
    const res = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(202);
    expect(res.body.version).toBe(1);
    expect((await world.as('alpha').get(`/api/supplier/invitations/${rfqId}`).expect(200)).body.state).toBe('open');
  });

  it('refuses a quote the instant the deadline passes, before the closing job has run', async () => {
    // Move the clock directly, without the scheduler tick the endpoint would run.
    await world.ctx.clock.advance(1 * HOUR + 1_000);
    expect((await world.ctx.c.rfqs.findOne({ number: { $exists: true } }))?.status).toBe('sent');

    const res = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(409);
    expect(res.body.error).toMatchObject({ code: 'RFQ_CLOSED' });
    expect(res.body.error.message).toContain('deadline has passed');
    // The supplier already sees it as closed, although the status field has not flipped yet.
    expect((await world.as('alpha').get(`/api/supplier/invitations/${rfqId}`).expect(200)).body.state).toBe('closed');
    expect(await world.ctx.c.quoteVersions.countDocuments({ supplierId: world.suppliers.alpha._id })).toBe(1);
  });

  it('closes the RFQ on the next tick, as the system, exactly once', async () => {
    const first = await world.scheduler.tick();
    expect(first.rfqsClosed).toBe(1);
    expect((await world.scheduler.tick()).rfqsClosed).toBe(0);

    const rfq = (await world.as('buyer').get(`/api/rfqs/${rfqId}`).expect(200)).body;
    expect(rfq).toMatchObject({ status: 'closed', closedBy: 'deadline', isPastDeadline: true });

    const audit = await world.as('manager').get(`/api/audit?rfqId=${rfqId}&action=rfq.status_changed`).expect(200);
    expect(audit.body.entries[0]).toMatchObject({ actor: { kind: 'system', name: 'scheduler' }, data: { from: 'sent', to: 'closed', closedBy: 'deadline' } });
    expect((await notificationsFor('alpha')).body[0].type).toBe('rfq_closed');
  });

  it('records each clock change in the audit trail', async () => {
    const audit = await world.as('manager').get('/api/audit?action=clock.advanced').expect(200);
    expect(audit.body.entries.length).toBe(4);
    expect(audit.body.entries[0].actor.role).toBe('buyer');
  });

  it('only moves the clock forward, and only for staff', async () => {
    const back = await world.as('buyer').post('/api/dev/clock/advance', { to: new Date(0).toISOString() }).expect(400);
    expect(back.body.error.code).toBe('CLOCK_FORWARD_ONLY');
    await world.as('alpha').post('/api/dev/clock/advance', { hours: 1 }).expect(403);
    const clock = await world.as('alpha').get('/api/clock').expect(200);
    expect(clock.body.offsetMs).toBeGreaterThan(72 * HOUR);
  });
});

describe('the on-time rule', () => {
  const rfq = (status: string, deadline: Date) => ({ status, deadline }) as never;
  const deadline = new Date('2027-01-10T08:00:00Z');

  it('judges a quote by the moment its request arrived', () => {
    expect(() => assertOpenAtArrival(rfq('sent', deadline), new Date(deadline.getTime() - 1))).not.toThrow();
    expect(() => assertOpenAtArrival(rfq('sent', deadline), deadline)).toThrow(/deadline has passed/);
    expect(() => assertOpenAtArrival(rfq('closed', deadline), new Date(deadline.getTime() - 1))).toThrow(/not open/);
    expect(() => assertOpenAtArrival(rfq('draft', deadline), new Date(deadline.getTime() - 1))).toThrow(/not open/);
  });
});

describe('a deadline that is already near or past when the RFQ is sent', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  afterAll(() => world.close());

  it('refuses a deadline in the past at creation', async () => {
    const res = await world
      .as('buyer')
      .post('/api/rfqs', { partId: id(world.part), currency: 'EUR', supplierIds: [id(world.suppliers.alpha)], deadline: new Date(Date.now() - HOUR).toISOString() })
      .expect(422);
    expect(res.body.error.code).toBe('DEADLINE_IN_PAST');
  });

  it('refuses to send an approved RFQ whose deadline has passed meanwhile', async () => {
    const created = await world
      .as('buyer')
      .post('/api/rfqs', { partId: id(world.part), currency: 'EUR', supplierIds: [id(world.suppliers.alpha)], submit: true, deadline: new Date(world.ctx.clock.now().getTime() + 2 * HOUR).toISOString() })
      .expect(201);
    await world.as('manager').post(`/api/approvals/${created.body.approvals[0].id}/decision`, { decision: 'approve' }).expect(200);
    await world.ctx.clock.advance(3 * HOUR);
    const res = await world.as('buyer').post(`/api/rfqs/${created.body.id}/send`).expect(409);
    expect(res.body.error.code).toBe('DEADLINE_PASSED');
    expect(await world.ctx.c.invitations.countDocuments()).toBe(0);
  });

  it('skips the reminder when the clock jumps straight past the deadline, and closes', async () => {
    const rfqId = await sendRfqTo(world, ['bravo'], { deadline: new Date(world.ctx.clock.now().getTime() + 48 * HOUR) });
    await world.ctx.clock.advance(49 * HOUR);
    const report = await world.scheduler.tick();
    expect(report).toMatchObject({ remindersSent: 0, rfqsClosed: 1 });
    expect((await world.as('buyer').get(`/api/rfqs/${rfqId}`).expect(200)).body.reminderSentAt).toBeNull();
  });
});
