import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, extraction, id, sendRfqTo, uploadAndExtract, type SupplierKey, type World } from '../helpers.js';

describe('the bid list rule', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  afterAll(() => world.close());

  const create = (keys: SupplierKey[], submit = false) =>
    world.as('buyer').post('/api/rfqs', { partId: id(world.part), currency: 'EUR', supplierIds: keys.map((k) => id(world.suppliers[k])), submit });

  it.each([
    ['candidate', 'charlie'],
    ['blocked', 'delta'],
  ] as const)('refuses a %s supplier when the RFQ is created', async (state, key) => {
    const res = await create(['alpha', key]).expect(422);
    expect(res.body.error.code).toBe('BID_LIST_INELIGIBLE');
    expect(res.body.error.details.suppliers).toEqual([{ id: id(world.suppliers[key]), name: world.suppliers[key].name, state }]);
    expect(res.body.error.message).toContain('Only Approved or Active suppliers');
    // Nothing was created, not even a draft.
    expect(await world.ctx.c.rfqs.countDocuments()).toBe(0);
  });

  it('accepts Approved and Active suppliers', async () => {
    const res = await create(['alpha', 'bravo']).expect(201);
    expect(res.body.status).toBe('draft');
    expect(res.body.bidList.map((b: { state: string }) => b.state).sort()).toEqual(['active', 'approved']);
  });

  it('refuses an ineligible supplier when the bid list is edited', async () => {
    const rfq = (await create(['alpha']).expect(201)).body;
    const res = await world.as('buyer').put(`/api/rfqs/${rfq.id}/bid-list`, { supplierIds: [id(world.suppliers.alpha), id(world.suppliers.charlie)] }).expect(422);
    expect(res.body.error.code).toBe('BID_LIST_INELIGIBLE');
    const after = await world.as('buyer').get(`/api/rfqs/${rfq.id}`).expect(200);
    expect(after.body.bidList).toHaveLength(1);
  });

  it('refuses an unknown supplier id and an empty list at submission', async () => {
    const unknown = await world.as('buyer').post('/api/rfqs', { partId: id(world.part), currency: 'EUR', supplierIds: ['0'.repeat(24)], submit: false }).expect(422);
    expect(unknown.body.error.code).toBe('UNKNOWN_SUPPLIER');
    const empty = (await create([]).expect(201)).body;
    const res = await world.as('buyer').post(`/api/rfqs/${empty.id}/submit`).expect(422);
    expect(res.body.error.code).toBe('BID_LIST_EMPTY');
  });

  it('locks the bid list once it has been submitted', async () => {
    const rfq = (await create(['alpha', 'bravo'], true).expect(201)).body;
    expect(rfq.status).toBe('pending_approval');
    const res = await world.as('buyer').put(`/api/rfqs/${rfq.id}/bid-list`, { supplierIds: [id(world.suppliers.alpha)] }).expect(409);
    expect(res.body.error.code).toBe('BID_LIST_LOCKED');
  });

  it('checks the rule again at approval: a supplier blocked meanwhile stops the manager', async () => {
    const rfq = (await create(['alpha', 'echo'], true).expect(201)).body;
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'block' }).expect(200);
    const res = await world.as('manager').post(`/api/approvals/${rfq.approvals[0].id}/decision`, { decision: 'approve' }).expect(422);
    expect(res.body.error.code).toBe('BID_LIST_INELIGIBLE');
    // The failed approval left no trace: the approval is still pending and the RFQ did not move.
    const after = await world.as('buyer').get(`/api/rfqs/${rfq.id}`).expect(200);
    expect(after.body.status).toBe('pending_approval');
    expect(after.body.approvals[0].status).toBe('pending');
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'unblock' }).expect(200);
  });

  it('checks the rule again at send: a supplier blocked after approval stops the RFQ', async () => {
    const rfq = (await create(['alpha', 'echo'], true).expect(201)).body;
    await world.as('manager').post(`/api/approvals/${rfq.approvals[0].id}/decision`, { decision: 'approve' }).expect(200);
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'block' }).expect(200);

    const res = await world.as('buyer').post(`/api/rfqs/${rfq.id}/send`).expect(422);
    expect(res.body.error.code).toBe('BID_LIST_INELIGIBLE');
    expect(await world.ctx.c.invitations.countDocuments({ rfqId: { $exists: true }, supplierId: world.suppliers.echo._id })).toBe(0);

    // The way out is to revise, which voids the approval, drop the supplier, and ask again.
    const revised = await world.as('buyer').post(`/api/rfqs/${rfq.id}/revise`).expect(200);
    expect(revised.body.status).toBe('draft');
    await world.as('buyer').put(`/api/rfqs/${rfq.id}/bid-list`, { supplierIds: [id(world.suppliers.alpha)] }).expect(200);
    await world.as('buyer').post(`/api/rfqs/${rfq.id}/send`).expect(409);
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'unblock' }).expect(200);
  });
});

describe('RFQ life cycle', () => {
  let world: World;
  let rfqId: string;
  beforeAll(async () => {
    world = await createWorld();
  });
  afterAll(() => world.close());

  it('cannot be sent before the manager approves the bid list', async () => {
    const draft = (await world.as('buyer').post('/api/rfqs', { partId: id(world.part), currency: 'eur', supplierIds: [id(world.suppliers.alpha), id(world.suppliers.bravo)] }).expect(201)).body;
    rfqId = draft.id;
    expect(draft).toMatchObject({ status: 'draft', currency: 'EUR', number: expect.stringMatching(/^RFQ-\d{4}-0001$/) });
    // The default deadline is 21 days out.
    const days = (new Date(draft.deadline).getTime() - world.ctx.clock.now().getTime()) / 86_400_000;
    expect(days).toBeGreaterThan(20);
    expect(days).toBeLessThan(22);

    const early = await world.as('buyer').post(`/api/rfqs/${rfqId}/send`).expect(409);
    expect(early.body.error).toMatchObject({ code: 'ILLEGAL_TRANSITION', details: { status: 'draft', event: 'send' } });

    const submitted = await world.as('buyer').post(`/api/rfqs/${rfqId}/submit`).expect(200);
    expect(submitted.body).toMatchObject({ status: 'pending_approval', allowedEvents: ['revise'] });
    await world.as('buyer').post(`/api/rfqs/${rfqId}/send`).expect(409);
  });

  it('is approved by the manager, never by the buyer who asked', async () => {
    const approvals = await world.as('manager').get('/api/approvals?status=pending').expect(200);
    expect(approvals.body).toHaveLength(1);
    const approval = approvals.body[0];
    expect(approval).toMatchObject({ type: 'bid_list', status: 'pending', overdue: false, rfq: { status: 'pending_approval' } });

    await world.as('buyer').post(`/api/approvals/${approval.id}/decision`, { decision: 'approve' }).expect(403);
    const noReason = await world.as('manager').post(`/api/approvals/${approval.id}/decision`, { decision: 'reject' }).expect(422);
    expect(noReason.body.error.code).toBe('COMMENT_REQUIRED');

    await world.as('manager').post(`/api/approvals/${approval.id}/decision`, { decision: 'approve' }).expect(200);
    const again = await world.as('manager').post(`/api/approvals/${approval.id}/decision`, { decision: 'approve' }).expect(409);
    expect(again.body.error.code).toBe('APPROVAL_NOT_PENDING');
  });

  it('is sent to the bid list and creates one invitation per supplier', async () => {
    const sent = await world.as('buyer').post(`/api/rfqs/${rfqId}/send`).expect(200);
    expect(sent.body).toMatchObject({ status: 'sent', invited: 2, quotesReceived: 0 });
    await world.as('buyer').post(`/api/rfqs/${rfqId}/send`).expect(409);

    for (const who of ['alpha', 'bravo'] as const) {
      const invitations = await world.as(who).get('/api/supplier/invitations').expect(200);
      expect(invitations.body).toHaveLength(1);
      expect(invitations.body[0]).toMatchObject({ id: rfqId, state: 'open', latestVersion: 0 });
    }
    expect((await world.as('echo').get('/api/supplier/invitations').expect(200)).body).toEqual([]);
  });

  it('keeps every version when a supplier submits and then revises', async () => {
    const first = await uploadAndExtract(world, 'alpha', rfqId, extraction({ total: 25 }));
    const second = await uploadAndExtract(world, 'alpha', rfqId, extraction({ material: 9, total: 24 }));
    const third = await uploadAndExtract(world, 'alpha', rfqId, extraction({ material: 8, total: 23 }));
    expect([first.version, second.version, third.version]).toEqual([1, 2, 3]);

    const own = await world.as('alpha').get(`/api/supplier/invitations/${rfqId}/quotes`).expect(200);
    expect(own.body.map((v: { version: number }) => v.version)).toEqual([3, 2, 1]);
    expect(own.body.map((v: { lines: { fields: { total: { value: number } } }[] }) => v.lines[0]?.fields.total.value)).toEqual([23, 24, 25]);
    // Three stored files, three immutable version records.
    expect(await world.ctx.c.files.countDocuments({ supplierId: world.suppliers.alpha._id })).toBe(3);

    const history = await world.as('buyer').get(`/api/rfqs/${rfqId}/suppliers/${id(world.suppliers.alpha)}/quote-versions`).expect(200);
    expect(history.body).toHaveLength(3);
    const comparison = await world.as('buyer').get(`/api/rfqs/${rfqId}/comparison`).expect(200);
    const alpha = comparison.body.suppliers.find((s: { supplierId: string }) => s.supplierId === id(world.suppliers.alpha));
    expect(alpha).toMatchObject({ versions: 3, current: { version: 3 }, newer: null });
  });

  it('numbers versions without gaps when two uploads arrive together', async () => {
    const [a, b] = await Promise.all([
      world.as('bravo').upload(`/api/supplier/invitations/${rfqId}/quotes`),
      world.as('bravo').upload(`/api/supplier/invitations/${rfqId}/quotes`),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect([a.body.version, b.body.version].sort()).toEqual([1, 2]);
    await world.scheduler.extraction.pump();
  });

  it('can be closed early by the buyer, after which uploads are refused', async () => {
    const closed = await world.as('buyer').post(`/api/rfqs/${rfqId}/close`).expect(200);
    expect(closed.body).toMatchObject({ status: 'closed', closedBy: 'buyer' });
    const res = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(409);
    expect(res.body.error.code).toBe('RFQ_CLOSED');
    expect((await world.as('alpha').get(`/api/supplier/invitations/${rfqId}`).expect(200)).body.state).toBe('closed');
  });

  it('writes one audit entry for every step, in order, on an intact chain', async () => {
    const audit = await world.as('manager').get(`/api/audit?rfqId=${rfqId}&limit=500`).expect(200);
    const actions = audit.body.entries.map((e: { action: string }) => e.action).reverse();
    expect(actions.slice(0, 9)).toEqual([
      'rfq.created',
      'approval.requested',
      'rfq.status_changed', // draft -> pending_approval
      'approval.approved',
      'rfq.status_changed', // pending_approval -> approved
      'rfq.status_changed', // approved -> sent
      'invitation.created',
      'invitation.created',
      'quote.submitted',
    ]);
    const statusChanges = audit.body.entries.filter((e: { action: string }) => e.action === 'rfq.status_changed').reverse();
    expect(statusChanges.map((e: { data: { from: string; to: string } }) => `${e.data.from}>${e.data.to}`)).toEqual([
      'draft>pending_approval',
      'pending_approval>approved',
      'approved>sent',
      'sent>closed',
    ]);
    expect((await world.as('manager').get('/api/audit/verify').expect(200)).body).toMatchObject({ ok: true });
  });

  it('sends a second RFQ through the helper used by the other test files', async () => {
    const other = await sendRfqTo(world, ['alpha']);
    expect((await world.as('buyer').get(`/api/rfqs/${other}`).expect(200)).body.number).toMatch(/-0002$/);
  });
});
