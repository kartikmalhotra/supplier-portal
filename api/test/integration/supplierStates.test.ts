import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, id, type World } from '../helpers.js';

/** The supplier state machine as the API exposes it: who may fire what, and what an illegal move returns. */
describe('supplier state transitions over HTTP', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  });
  afterAll(() => world.close());

  const transition = (who: 'manager' | 'buyer', supplier: keyof World['suppliers'], event: string, reason?: string) =>
    world.as(who).post(`/api/suppliers/${id(world.suppliers[supplier])}/transitions`, { event, ...(reason ? { reason } : {}) });

  it('approves a candidate, issues one supplier code per site, and records it in the audit log', async () => {
    const res = await transition('manager', 'charlie', 'approve').expect(200);
    expect(res.body.state).toBe('approved');
    expect(res.body.bidListEligible).toBe(true);
    const codes = res.body.sites.map((s: { code: string }) => s.code);
    expect(codes).toHaveLength(2);
    expect(new Set(codes).size).toBe(2);
    expect(codes[0]).toMatch(/^S\d{5}-01$/);
    expect(codes[1]).toMatch(/^S\d{5}-02$/);

    const audit = await world.as('manager').get(`/api/audit?entityId=${id(world.suppliers.charlie)}`).expect(200);
    expect(audit.body.entries[0]).toMatchObject({
      action: 'supplier.state_changed',
      actor: { role: 'manager' },
      data: { from: 'candidate', to: 'approved', event: 'approve', siteCodes: codes },
    });
  });

  it('rejects an illegal transition with a clear error and changes nothing', async () => {
    const res = await transition('manager', 'charlie', 'approve').expect(409);
    expect(res.body.error).toMatchObject({
      code: 'ILLEGAL_TRANSITION',
      details: { state: 'approved', event: 'approve', allowed: ['award', 'block'] },
    });
    expect(res.body.error.message).toContain('"approved" cannot "approve"');
    const after = await world.ctx.c.suppliers.findOne({ _id: world.suppliers.charlie._id });
    expect(after).toMatchObject({ state: 'approved', version: 2 });
  });

  it('does not let anyone promote a supplier to Active by hand: only an approved award does that', async () => {
    const res = await transition('manager', 'alpha', 'award').expect(403);
    expect(res.body.error.code).toBe('TRANSITION_NOT_PERMITTED');
    expect((await world.ctx.c.suppliers.findOne({ _id: world.suppliers.alpha._id }))?.state).toBe('approved');
  });

  it('refuses a buyer, and an unknown event, before the state machine is even asked', async () => {
    await transition('buyer', 'alpha', 'block').expect(403);
    const res = await transition('manager', 'alpha', 'promote').expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('blocks from any state and restores the previous state on unblock', async () => {
    const blocked = await transition('manager', 'bravo', 'block', 'Quality escape under investigation').expect(200);
    expect(blocked.body).toMatchObject({ state: 'blocked', blockedFrom: 'active', bidListEligible: false });

    // Blocked is a dead end for everything except unblock.
    for (const event of ['approve', 'block', 'award']) {
      const res = await transition('manager', 'bravo', event);
      expect([403, 409]).toContain(res.status);
    }
    const restored = await transition('manager', 'bravo', 'unblock').expect(200);
    expect(restored.body).toMatchObject({ state: 'active', blockedFrom: null });

    const audit = await world.as('manager').get(`/api/audit?entityId=${id(world.suppliers.bravo)}`).expect(200);
    expect(audit.body.entries.map((e: { data: { event: string } }) => e.data.event)).toEqual(['unblock', 'block']);
    expect(audit.body.entries[1].data.reason).toBe('Quality escape under investigation');
  });

  it('lets exactly one of two simultaneous transitions win', async () => {
    const results = await Promise.all([transition('manager', 'echo', 'block'), transition('manager', 'echo', 'block')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const entries = await world.ctx.c.audit.find({ 'entity.id': id(world.suppliers.echo) }).toArray();
    expect(entries).toHaveLength(1);
  });

  it('refuses a state the machine does not know, at the database itself', async () => {
    await expect(
      world.ctx.c.suppliers.updateOne({ _id: world.suppliers.alpha._id }, { $set: { state: 'preferred' as never } }),
    ).rejects.toThrow(/validation/i);
  });

  it('returns 404 for a supplier that does not exist', async () => {
    await world.as('manager').post('/api/suppliers/000000000000000000000000/transitions', { event: 'block' }).expect(404);
  });
});
