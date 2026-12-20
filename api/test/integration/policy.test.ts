import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RouteEntry } from '../../src/http/policy.js';
import type { Role } from '../../src/types.js';
import { createWorld, TEST_PASSWORD, type UserKey, type World } from '../helpers.js';

/**
 * Role-based access, checked for every route the application registers.
 *
 * The test walks the route table itself, so a route added tomorrow is covered without anyone
 * remembering to write a test for it. And because a route cannot be registered without an access
 * rule, there is no such thing as an unprotected route that this walk would miss.
 */
describe('route access policy', () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
    // This file calls every route as every role. With demo mode on, "POST /dev/reset" would wipe the fixtures.
    world.ctx.config.DEMO_MODE = false;
  });
  afterAll(() => world.close());

  const urlOf = (route: RouteEntry) => `/api${route.path.replace(/:\w+/g, '0'.repeat(24))}`;
  const call = (route: RouteEntry, token?: string) => {
    const test = request(world.app)[route.method](urlOf(route));
    return token ? test.set('Authorization', `Bearer ${token}`) : test;
  };
  const USER_FOR_ROLE: Record<Role, UserKey> = { buyer: 'buyer', manager: 'manager', supplier: 'alpha' };

  it('exposes exactly three routes without sign-in', () => {
    const open = world.routes.filter((r) => r.access.kind === 'public').map((r) => `${r.method} ${r.path}`);
    expect(open.sort()).toEqual(['get /auth/demo-accounts', 'get /health', 'post /auth/login']);
  });

  it('answers 401 on every other route when there is no token', async () => {
    const guarded = world.routes.filter((r) => r.access.kind === 'roles');
    expect(guarded.length).toBeGreaterThan(25);
    for (const route of guarded) {
      const res = await call(route);
      expect(res.status, `${route.method} ${route.path}`).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('answers 403 to every role a route does not list, and lets every listed role past the gate', async () => {
    let denied = 0;
    let admitted = 0;
    for (const route of world.routes) {
      if (route.access.kind !== 'roles') continue;
      for (const role of ['buyer', 'manager', 'supplier'] as const) {
        const res = await call(route, world.tokens[USER_FOR_ROLE[role]]);
        const label = `${route.method} ${route.path} as ${role}`;
        if (route.access.roles.includes(role)) {
          // Past the gate: the handler may still say 400 or 404 for the placeholder id, but never 401 or 403-by-role.
          expect(res.status, label).not.toBe(401);
          if (res.status === 403) expect(res.body.error.code, label).not.toBe('FORBIDDEN');
          admitted += 1;
        } else {
          expect(res.status, label).toBe(403);
          expect(res.body.error.code, label).toBe('FORBIDDEN');
          denied += 1;
        }
      }
    }
    expect(denied).toBeGreaterThan(30);
    expect(admitted).toBeGreaterThan(30);
  });

  it('keeps the audit log for the manager alone', () => {
    const audit = world.routes.filter((r) => r.path.startsWith('/audit'));
    expect(audit).toHaveLength(2);
    for (const route of audit) expect(route.access).toEqual({ kind: 'roles', roles: ['manager'] });
  });

  it('has no route that lets a supplier name a supplier, except the comment thread that checks it', () => {
    const supplierRoutes = world.routes.filter((r) => r.access.kind === 'roles' && r.access.roles.includes('supplier'));
    const withSupplierParam = supplierRoutes.filter((r) => r.path.includes(':supplierId')).map((r) => `${r.method} ${r.path}`);
    expect(withSupplierParam.sort()).toEqual(['get /rfqs/:rfqId/threads/:supplierId/comments', 'post /rfqs/:rfqId/threads/:supplierId/comments']);
  });

  describe('sign-in', () => {
    it('returns a token and the user for a correct password', async () => {
      const res = await world.anonymous.post('/api/auth/login', { email: 'ALPHA@test.example', password: TEST_PASSWORD }).expect(200);
      expect(res.body.user).toMatchObject({ role: 'supplier', supplier: { name: 'Alpha Castings', state: 'approved' } });
      const me = await request(world.app).get('/api/auth/me').set('Authorization', `Bearer ${res.body.token}`).expect(200);
      expect(me.body.email).toBe('alpha@test.example');
    });

    it('gives the same answer for a wrong password and an unknown account', async () => {
      const wrong = await world.anonymous.post('/api/auth/login', { email: 'alpha@test.example', password: 'nope' }).expect(401);
      const unknown = await world.anonymous.post('/api/auth/login', { email: 'nobody@test.example', password: 'nope' }).expect(401);
      expect(wrong.body).toEqual(unknown.body);
    });

    it('pauses sign-in after ten failures for one account from one address', async () => {
      for (let i = 0; i < 10; i += 1) {
        await world.anonymous.post('/api/auth/login', { email: 'delta@test.example', password: 'wrong' }).expect(401);
      }
      const res = await world.anonymous.post('/api/auth/login', { email: 'delta@test.example', password: TEST_PASSWORD }).expect(429);
      expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
      // Other accounts are not affected.
      await world.anonymous.post('/api/auth/login', { email: 'bravo@test.example', password: TEST_PASSWORD }).expect(200);
    });

    it('never stores or returns a password', async () => {
      const stored = await world.ctx.c.users.findOne({ email: 'alpha@test.example' });
      expect(stored?.passwordHash).toMatch(/^scrypt\$/);
      expect(stored?.passwordHash).not.toContain(TEST_PASSWORD);
      const res = await world.anonymous.post('/api/auth/login', { email: 'alpha@test.example', password: TEST_PASSWORD }).expect(200);
      expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    });
  });
});
