import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isWorkingDay } from '../../src/domain/workingDays.js';
import { resetDemoData, seedDemoData } from '../../src/seed/seed.js';
import { AuditLog } from '../../src/services/audit.js';
import { createWorld, extraction, id, PART_NUMBER, sendRfqTo, uploadAndExtract, type World } from '../helpers.js';

describe('audit log', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
    const rfqId = await sendRfqTo(world, ['alpha', 'bravo']);
    await uploadAndExtract(world, 'alpha', rfqId);
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.charlie)}/transitions`, { event: 'approve' }).expect(200);
  });
  afterAll(() => world.close());

  const verify = async () => (await world.as('manager').get('/api/audit/verify').expect(200)).body;

  it('is a gapless sequence in which every entry carries the hash of the one before', async () => {
    const entries = await world.ctx.c.audit.find({}).sort({ seq: 1 }).toArray();
    expect(entries.length).toBeGreaterThan(8);
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
    expect(entries[0]?.prevHash).toBe('0'.repeat(64));
    for (let i = 1; i < entries.length; i += 1) expect(entries[i]?.prevHash).toBe(entries[i - 1]?.hash);
    expect(await verify()).toMatchObject({ ok: true, entries: entries.length, headHash: entries.at(-1)?.hash });
  });

  it('has no route that changes or deletes an entry', () => {
    const writes = world.routes.filter((r) => r.path.startsWith('/audit') && r.method !== 'get');
    expect(writes).toEqual([]);
  });

  it('can be read by the manager, filtered and paged, and by nobody else', async () => {
    const page = await world.as('manager').get('/api/audit?limit=3').expect(200);
    expect(page.body.entries).toHaveLength(3);
    expect(page.body.nextBeforeSeq).toBe(page.body.entries[2].seq);
    const next = await world.as('manager').get(`/api/audit?limit=3&beforeSeq=${page.body.nextBeforeSeq}`).expect(200);
    expect(next.body.entries[0].seq).toBe(page.body.entries[2].seq - 1);
    const byAction = await world.as('manager').get('/api/audit?action=supplier.state_changed').expect(200);
    expect(byAction.body.entries).toHaveLength(1);
    await world.as('buyer').get('/api/audit').expect(403);
    await world.as('alpha').get('/api/audit').expect(403);
  });

  it('rolls back the state change when its audit entry cannot be written', async () => {
    // Break the chain head so that the append fails inside the transaction.
    const before = await world.ctx.c.suppliers.findOne({ _id: world.suppliers.echo._id });
    const insertMany = world.ctx.c.audit.insertMany.bind(world.ctx.c.audit);
    world.ctx.c.audit.insertMany = (() => Promise.reject(new Error('disk full'))) as never;
    try {
      await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'block' }).expect(500);
    } finally {
      world.ctx.c.audit.insertMany = insertMany;
    }
    const after = await world.ctx.c.suppliers.findOne({ _id: world.suppliers.echo._id });
    expect(after).toMatchObject({ state: before?.state, version: before?.version });
    expect(await verify()).toMatchObject({ ok: true });
  });

  it('detects an edited entry and names where the chain breaks', async () => {
    const target = await world.ctx.c.audit.findOne({ action: 'rfq.status_changed' });
    await world.ctx.c.audit.updateOne({ _id: target!._id }, { $set: { 'data.to': 'awarded' } });
    expect(await verify()).toMatchObject({ ok: false, brokenAtSeq: target!.seq, problem: expect.stringContaining('does not match its hash') });
    await world.ctx.c.audit.updateOne({ _id: target!._id }, { $set: { 'data.to': target!.data.to } });
    expect(await verify()).toMatchObject({ ok: true });
  });

  it('detects a removed entry, in the middle or at the end', async () => {
    const middle = await world.ctx.c.audit.findOne({ seq: 4 });
    await world.ctx.c.audit.deleteOne({ _id: middle!._id });
    expect(await verify()).toMatchObject({ ok: false, brokenAtSeq: 5, problem: expect.stringContaining('missing or out of order') });
    await world.ctx.c.audit.insertOne(middle!);
    expect(await verify()).toMatchObject({ ok: true });

    const last = await world.ctx.c.audit.findOne({}, { sort: { seq: -1 } });
    await world.ctx.c.audit.deleteOne({ _id: last!._id });
    expect(await verify()).toMatchObject({ ok: false, problem: expect.stringContaining('chain head') });
    await world.ctx.c.audit.insertOne(last!);
    expect(await verify()).toMatchObject({ ok: true });
  });

  it('puts state changes made at the same moment into one order, within one process and across two', async () => {
    const headSeq = async () => (await world.ctx.c.auditHead.findOne({ _id: 'head' }))?.seq ?? 0;

    // One API process: two supplier state changes arrive together. Both succeed and take the next two numbers.
    const start = await headSeq();
    const [unblock, block] = await Promise.all([
      world.as('manager').post(`/api/suppliers/${id(world.suppliers.delta)}/transitions`, { event: 'unblock' }),
      world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'block' }),
    ]);
    expect([unblock.status, block.status]).toEqual([200, 200]);
    const pair = await world.ctx.c.audit.find({ seq: { $gt: start } }).sort({ seq: 1 }).toArray();
    expect(pair.map((e) => e.seq)).toEqual([start + 1, start + 2]);
    expect(pair.map((e) => e.entity.id).sort()).toEqual([id(world.suppliers.delta), id(world.suppliers.echo)].sort());
    expect(pair[1]?.prevHash).toBe(pair[0]?.hash);

    // Two API processes on one database. A second AuditLog has its own in-process queue, so only MongoDB can
    // order the two. Transactions that overlap collide on the chain head (and on the unique sequence number);
    // the database rolls the later one back and the driver runs it again, behind the one that committed.
    const otherProcess = new AuditLog(world.ctx.database, world.ctx.clock);
    const write = (log: AuditLog, name: string) =>
      log.transaction(async (tx) => {
        await world.ctx.c.settings.updateOne({ _id: `ordering-${name}` }, { $set: { value: name } }, { upsert: true, session: tx.session });
        tx.audit({ actor: { kind: 'system', name }, action: 'test.simultaneous', entity: { type: 'test', id: name } });
      });
    const before = await headSeq();
    await Promise.all(Array.from({ length: 8 }, (_, i) => write(i % 2 === 0 ? world.ctx.audit : otherProcess, `writer-${i}`)));
    const entries = await world.ctx.c.audit.find({ seq: { $gt: before } }).sort({ seq: 1 }).toArray();
    expect(entries.map((e) => e.seq)).toEqual(Array.from({ length: 8 }, (_, i) => before + 1 + i));
    expect(new Set(entries.map((e) => e.entity.id)).size).toBe(8);
    expect(await world.ctx.c.settings.countDocuments({ _id: { $regex: /^ordering-/ } })).toBe(8);
    expect(await verify()).toMatchObject({ ok: true, entries: before + 8 });
  });
});

describe('award with a share of business', () => {
  let world: World;
  let rfqId: string;
  const alphaId = () => id(world.suppliers.alpha);
  const bravoId = () => id(world.suppliers.bravo);
  const award = (allocations: { supplierId: string; sharePct: number }[], rationale = 'Lowest landed cost with a second source for capacity') =>
    world.as('buyer').post(`/api/rfqs/${rfqId}/award`, { allocations, rationale });

  beforeAll(async () => {
    world = await createWorld();
    rfqId = await sendRfqTo(world, ['alpha', 'bravo', 'echo']);
    await uploadAndExtract(world, 'alpha', rfqId, extraction({ material: 9, total: 24 }));
    await uploadAndExtract(world, 'bravo', rfqId, extraction({ total: 25 }));
    await uploadAndExtract(world, 'echo', rfqId, extraction({ material: 12, total: 27 }));
  });
  afterAll(() => world.close());

  const confirm = async (name: string) => {
    const comparison = await world.as('buyer').get(`/api/rfqs/${rfqId}/comparison`).expect(200);
    const row = comparison.body.suppliers.find((s: { supplierName: string }) => s.supplierName === name);
    await world.as('buyer').post(`/api/quote-versions/${row.current.id}/confirm`).expect(200);
  };

  it('cannot be recommended while the RFQ is still open', async () => {
    await confirm('Alpha Castings');
    const res = await award([{ supplierId: alphaId(), sharePct: 100 }]).expect(409);
    expect(res.body.error).toMatchObject({ code: 'ILLEGAL_TRANSITION', details: { status: 'sent', event: 'recommend_award' } });
    await world.as('buyer').post(`/api/rfqs/${rfqId}/close`).expect(200);
  });

  it('needs shares that add up to 100, distinct invited suppliers, and confirmed quotes', async () => {
    expect((await award([{ supplierId: alphaId(), sharePct: 60 }, { supplierId: bravoId(), sharePct: 30 }]).expect(422)).body.error.code).toBe('SHARE_NOT_100');
    expect((await award([{ supplierId: alphaId(), sharePct: 50 }, { supplierId: alphaId(), sharePct: 50 }]).expect(422)).body.error.code).toBe('DUPLICATE_SUPPLIER');
    expect((await award([{ supplierId: id(world.suppliers.charlie), sharePct: 100 }]).expect(422)).body.error.code).toBe('NOT_INVITED');
    // Bravo's figures have not been confirmed by the buyer yet.
    const unconfirmed = await award([{ supplierId: alphaId(), sharePct: 60 }, { supplierId: bravoId(), sharePct: 40 }]).expect(409);
    expect(unconfirmed.body.error).toMatchObject({ code: 'QUOTE_NOT_CONFIRMED', details: { supplierId: bravoId() } });
    expect((await world.as('buyer').get(`/api/rfqs/${rfqId}`).expect(200)).body).toMatchObject({ status: 'closed', award: null });
  });

  it('goes to the manager as a 60/40 split and locks the figures meanwhile', async () => {
    await confirm('Bravo Machining');
    const res = await award([{ supplierId: alphaId(), sharePct: 60 }, { supplierId: bravoId(), sharePct: 40 }]).expect(201);
    expect(res.body).toMatchObject({ status: 'award_pending', award: { status: 'pending_approval' } });
    expect(res.body.award.allocations).toEqual([
      { supplierId: alphaId(), supplierName: 'Alpha Castings', sharePct: 60, totalUnitPrice: 24 },
      { supplierId: bravoId(), supplierName: 'Bravo Machining', sharePct: 40, totalUnitPrice: 25 },
    ]);
    const pending = (await world.as('manager').get('/api/approvals?status=pending').expect(200)).body;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ type: 'award', snapshot: { rationale: expect.any(String) } });

    const comparison = await world.as('buyer').get(`/api/rfqs/${rfqId}/comparison`).expect(200);
    const echo = comparison.body.suppliers.find((s: { supplierName: string }) => s.supplierName === 'Echo Outsider');
    const locked = await world.as('buyer').patch(`/api/quote-versions/${echo.current.id}/review`, { target: { kind: 'money', partNumber: PART_NUMBER, field: 'material' }, action: 'accept' }).expect(409);
    expect(locked.body.error.code).toBe('RFQ_LOCKED');
  });

  it('on approval moves the Approved winner to Active, leaves the Active one Active, and tells each supplier only its own result', async () => {
    const [approval] = (await world.as('manager').get('/api/approvals?status=pending').expect(200)).body;
    await world.as('buyer').post(`/api/approvals/${approval.id}/decision`, { decision: 'approve' }).expect(403);
    await world.as('manager').post(`/api/approvals/${approval.id}/decision`, { decision: 'approve' }).expect(200);

    const rfq = (await world.as('buyer').get(`/api/rfqs/${rfqId}`).expect(200)).body;
    expect(rfq).toMatchObject({ status: 'awarded', award: { status: 'approved' }, allowedEvents: [] });
    const suppliers = (await world.as('buyer').get('/api/suppliers').expect(200)).body as { name: string; state: string }[];
    const stateOf = (name: string) => suppliers.find((s) => s.name === name)?.state;
    expect(stateOf('Alpha Castings')).toBe('active'); // was approved
    expect(stateOf('Bravo Machining')).toBe('active'); // already active
    expect(stateOf('Echo Outsider')).toBe('approved'); // invited, not awarded

    const outcomeFor = async (who: 'alpha' | 'bravo' | 'echo') => (await world.as(who).get(`/api/supplier/invitations/${rfqId}`).expect(200)).body.outcome;
    expect(await outcomeFor('alpha')).toEqual({ awarded: true, sharePct: 60 });
    expect(await outcomeFor('bravo')).toEqual({ awarded: true, sharePct: 40 });
    expect(await outcomeFor('echo')).toEqual({ awarded: false, sharePct: 0 });
    // The loser learns it lost, not who won or at what split.
    const echoNotifications = JSON.stringify((await world.as('echo').get('/api/notifications').expect(200)).body);
    expect(echoNotifications).toContain('"awarded":false');
    expect(echoNotifications).toContain('"sharePct":0');
    for (const hidden of ['Alpha', 'Bravo', alphaId(), bravoId(), '"sharePct":60', '"sharePct":40']) {
      expect(echoNotifications).not.toContain(hidden);
    }

    const audit = await world.as('manager').get(`/api/audit?rfqId=${rfqId}&limit=6`).expect(200);
    expect(audit.body.entries.map((e: { action: string }) => e.action).reverse()).toEqual([
      'award.recommended',
      'approval.requested',
      'approval.approved',
      'supplier.state_changed',
      'rfq.status_changed',
      'award.approved',
    ]);
    const promoted = audit.body.entries.find((e: { action: string }) => e.action === 'supplier.state_changed');
    expect(promoted).toMatchObject({ supplierId: alphaId(), actor: { role: 'manager' }, data: { from: 'approved', to: 'active', event: 'award' } });
    expect((await world.as('manager').get('/api/audit/verify').expect(200)).body.ok).toBe(true);
  });

  it('is undone as a whole if a winner turns out to be blocked: nothing is half-awarded', async () => {
    const second = await sendRfqTo(world, ['alpha', 'echo']);
    await uploadAndExtract(world, 'alpha', second);
    await uploadAndExtract(world, 'echo', second);
    for (const name of ['Alpha Castings', 'Echo Outsider']) {
      const comparison = await world.as('buyer').get(`/api/rfqs/${second}/comparison`).expect(200);
      const row = comparison.body.suppliers.find((s: { supplierName: string }) => s.supplierName === name);
      await world.as('buyer').post(`/api/quote-versions/${row.current.id}/confirm`).expect(200);
    }
    await world.as('buyer').post(`/api/rfqs/${second}/close`).expect(200);
    await world.as('buyer').post(`/api/rfqs/${second}/award`, { allocations: [{ supplierId: alphaId(), sharePct: 50 }, { supplierId: id(world.suppliers.echo), sharePct: 50 }], rationale: 'Dual source' }).expect(201);
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'block' }).expect(200);

    const [approval] = (await world.as('manager').get('/api/approvals?status=pending').expect(200)).body;
    const res = await world.as('manager').post(`/api/approvals/${approval.id}/decision`, { decision: 'approve' }).expect(409);
    expect(res.body.error.code).toBe('AWARD_SUPPLIER_NOT_ELIGIBLE');
    expect((await world.as('buyer').get(`/api/rfqs/${second}`).expect(200)).body).toMatchObject({ status: 'award_pending', award: { status: 'pending_approval' } });

    // The manager rejects, and the RFQ returns to the buyer.
    await world.as('manager').post(`/api/approvals/${approval.id}/decision`, { decision: 'reject', comment: 'Echo is blocked; re-source' }).expect(200);
    expect((await world.as('buyer').get(`/api/rfqs/${second}`).expect(200)).body).toMatchObject({ status: 'closed', award: { status: 'rejected' } });
  });
});

describe('escalation of an approval left untouched', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  afterAll(() => world.close());

  it('gives a bid list approval a limit of two working days in the plant calendar', async () => {
    const created = await world.as('buyer').post('/api/rfqs', { partId: id(world.part), currency: 'EUR', supplierIds: [id(world.suppliers.alpha)], submit: true }).expect(201);
    const approval = created.body.approvals[0];
    const requested = new Date(approval.requestedAt);
    const due = new Date(approval.dueAt);
    expect(isWorkingDay(due, world.ctx.calendar)).toBe(true);
    // Count the working days strictly after the request, up to and including the due day.
    let workingDays = 0;
    for (let t = requested.getTime() + 86_400_000; t <= due.getTime(); t += 86_400_000) {
      if (isWorkingDay(new Date(t), world.ctx.calendar)) workingDays += 1;
    }
    expect(workingDays).toBe(2);
    expect(approval).toMatchObject({ overdue: false, escalatedAt: null });
  });

  it('does not escalate before the limit', async () => {
    await world.ctx.clock.advance(20 * 3_600_000);
    expect((await world.scheduler.tick()).approvalsEscalated).toBe(0);
  });

  it('escalates once past the limit, to the manager, with an audit entry', async () => {
    // Seven calendar days always contain more than two working days.
    await world.ctx.clock.advance(7 * 86_400_000);
    expect((await world.scheduler.tick()).approvalsEscalated).toBe(1);
    expect((await world.scheduler.tick()).approvalsEscalated).toBe(0);

    const [approval] = (await world.as('manager').get('/api/approvals?status=pending').expect(200)).body;
    expect(approval).toMatchObject({ overdue: true, escalatedAt: expect.any(String) });
    const audit = await world.as('manager').get('/api/audit?action=approval.escalated').expect(200);
    expect(audit.body.entries).toHaveLength(1);
    expect(audit.body.entries[0]).toMatchObject({ actor: { kind: 'system' }, data: { type: 'bid_list', escalatedTo: 'manager' } });
    expect(audit.body.entries[0].data.overdueHours).toBeGreaterThan(24);
    const notifications = (await world.as('manager').get('/api/notifications').expect(200)).body;
    expect(notifications[0]).toMatchObject({ type: 'approval_escalated' });
  });

  it('records that the approval had been escalated when it is finally decided', async () => {
    const [approval] = (await world.as('manager').get('/api/approvals?status=pending').expect(200)).body;
    await world.as('manager').post(`/api/approvals/${approval.id}/decision`, { decision: 'approve' }).expect(200);
    const audit = await world.as('manager').get('/api/audit?action=approval.approved').expect(200);
    expect(audit.body.entries[0].data.wasEscalated).toBe(true);
    expect((await world.scheduler.tick()).approvalsEscalated).toBe(0);
  });
});

describe('demo seed', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
    // Start from an empty database, as a first `docker compose up` does.
    for (const collection of Object.values(world.ctx.c)) await (collection as { deleteMany: (f: object) => Promise<unknown> }).deleteMany({});
    await seedDemoData(world.ctx);
  });
  afterAll(() => world.close());

  it('creates one buyer, one manager, four suppliers in the four states, and one part with a model', async () => {
    const { c } = world.ctx;
    expect((await c.users.find({ role: 'buyer' }).toArray()).length).toBe(1);
    expect((await c.users.find({ role: 'manager' }).toArray()).length).toBe(1);
    expect((await c.suppliers.find({}).toArray()).map((s) => s.state).sort()).toEqual(['active', 'approved', 'blocked', 'candidate']);
    expect(await c.users.countDocuments({ role: 'supplier' })).toBe(4);
    const parts = await c.parts.find({}).toArray();
    expect(parts).toHaveLength(1);
    expect(parts[0]?.model.lods.full.file).toBeTruthy();
  });

  it('takes its RFQ through the real services, so the audit trail of a fresh install verifies', async () => {
    const rfq = await world.ctx.c.rfqs.findOne({});
    expect(rfq).toMatchObject({ status: 'sent', number: expect.stringMatching(/^RFQ-\d{4}-0001$/) });
    expect(await world.ctx.c.invitations.countDocuments({ rfqId: rfq!._id })).toBe(2);
    const actions = (await world.ctx.c.audit.find({}).sort({ seq: 1 }).toArray()).map((e) => e.action);
    expect(actions.filter((a) => a === 'supplier.imported')).toHaveLength(4);
    expect(actions).toEqual(expect.arrayContaining(['rfq.created', 'approval.requested', 'approval.approved', 'invitation.created', 'comment.created']));
    expect(await world.ctx.audit.verify()).toMatchObject({ ok: true });
  });

  it('can be wiped and seeded again', async () => {
    await resetDemoData(world.ctx);
    expect(await world.ctx.c.suppliers.countDocuments()).toBe(4);
    expect(await world.ctx.c.rfqs.countDocuments()).toBe(1);
    expect(await world.ctx.audit.verify()).toMatchObject({ ok: true });
  });
});
