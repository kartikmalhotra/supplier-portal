import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { ANY_USER, PolicyRouter } from '../../src/http/policy.js';
import { attachWebSocket } from '../../src/ws.js';
import { createWorld, extraction, FAKE_WORKBOOK, id, sendRfqTo, type SupplierKey, type World } from '../helpers.js';

/**
 * Supplier isolation, proven from the outside.
 *
 * Alpha and Bravo are invited to RFQ 1 and compete for it. Echo is invited to RFQ 2 only.
 * Charlie is invited to nothing. Each of them tries to reach the others' data through every door:
 * lists, direct ids in the URL, ids in the body, files, comments, the 3D model, and the live channel.
 *
 * Canary values (a file name, a price, a comment) are planted in each supplier's data. Whatever a
 * route answers, a canary of one supplier must never appear in a response to another.
 */
const CANARY = {
  alpha: { file: 'alpha-canary-file.xlsx', total: 7777.77, comment: 'ALPHA-CANARY-COMMENT' },
  bravo: { file: 'bravo-canary-file.xlsx', total: 8888.88, comment: 'BRAVO-CANARY-COMMENT' },
  echo: { file: 'echo-canary-file.xlsx', total: 9999.99, comment: 'ECHO-CANARY-COMMENT' },
} as const;

describe('supplier isolation', () => {
  let world: World;
  let rfq1: string;
  let rfq2: string;
  const owned: Record<'alpha' | 'bravo' | 'echo', { fileId: string; versionId: string; commentId: string }> = {} as never;

  /** Everything that identifies `who` and must not leak to anyone else. */
  const secretsOf = (who: 'alpha' | 'bravo' | 'echo'): string[] => [
    id(world.suppliers[who]),
    world.suppliers[who].name,
    world.users[who].name,
    world.users[who].email,
    CANARY[who].file,
    String(CANARY[who].total),
    CANARY[who].comment,
    owned[who].fileId,
    owned[who].versionId,
    owned[who].commentId,
  ];

  const expectNoLeak = (body: unknown, viewer: SupplierKey, context: string): void => {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? null);
    for (const other of (['alpha', 'bravo', 'echo'] as const).filter((s) => s !== viewer)) {
      for (const secret of secretsOf(other)) {
        expect(text.includes(secret), `${context}: response to ${viewer} contains ${other}'s "${secret}"`).toBe(false);
      }
    }
  };

  beforeAll(async () => {
    world = await createWorld();
    // As in production. In demo mode the sign-in page lists the seeded accounts, supplier names included.
    world.ctx.config.DEMO_MODE = false;
    rfq1 = await sendRfqTo(world, ['alpha', 'bravo']);
    rfq2 = await sendRfqTo(world, ['echo']);
    for (const [who, rfqId] of [['alpha', rfq1], ['bravo', rfq1], ['echo', rfq2]] as const) {
      world.docsvc.queue.push(extraction({ total: CANARY[who].total }));
      const uploaded = await world.as(who).upload(`/api/supplier/invitations/${rfqId}/quotes`, FAKE_WORKBOOK, CANARY[who].file).expect(202);
      await world.scheduler.extraction.pump();
      const comment = await world
        .as(who)
        .post(`/api/rfqs/${rfqId}/threads/${id(world.suppliers[who])}/comments`, {
          partId: id(world.part),
          body: CANARY[who].comment,
          anchor: { nodePath: 'Body/Hood', localPosition: [0, 1, 0], localNormal: [0, 1, 0], modelPosition: [0, 1, 0], modelVersion: 'testmodel1' },
        })
        .expect(201);
      owned[who] = { fileId: uploaded.body.file.id, versionId: uploaded.body.id, commentId: comment.body.id };
    }
    // The buyer answers in Alpha's thread: staff comments are part of that supplier's thread only.
    await world.as('buyer').post(`/api/rfqs/${rfq1}/threads/${id(world.suppliers.alpha)}/comments`, { partId: id(world.part), body: 'Buyer reply to Alpha only' }).expect(201);
  });
  afterAll(() => world.close());

  describe('lists show only what belongs to the caller', () => {
    it('invitations', async () => {
      expect((await world.as('alpha').get('/api/supplier/invitations').expect(200)).body.map((r: { id: string }) => r.id)).toEqual([rfq1]);
      expect((await world.as('echo').get('/api/supplier/invitations').expect(200)).body.map((r: { id: string }) => r.id)).toEqual([rfq2]);
      expect((await world.as('charlie').get('/api/supplier/invitations').expect(200)).body).toEqual([]);
    });

    it('quote versions on a shared RFQ', async () => {
      const alpha = await world.as('alpha').get(`/api/supplier/invitations/${rfq1}/quotes`).expect(200);
      const bravo = await world.as('bravo').get(`/api/supplier/invitations/${rfq1}/quotes`).expect(200);
      expect(alpha.body.map((v: { id: string }) => v.id)).toEqual([owned.alpha.versionId]);
      expect(bravo.body.map((v: { id: string }) => v.id)).toEqual([owned.bravo.versionId]);
      expect(alpha.body[0].lines[0].fields.total.value).toBe(CANARY.alpha.total);
      expectNoLeak(alpha.body, 'alpha', 'own quotes');
      expectNoLeak(bravo.body, 'bravo', 'own quotes');
    });

    it('the RFQ a supplier sees carries no bid list, no competitor and no internal status', async () => {
      const view = (await world.as('alpha').get(`/api/supplier/invitations/${rfq1}`).expect(200)).body;
      expect(Object.keys(view).sort()).toEqual(
        ['currency', 'deadline', 'id', 'invitedAt', 'latestVersion', 'lines', 'number', 'outcome', 'reminderSentAt', 'round', 'state', 'timezone', 'title'].sort(),
      );
      expectNoLeak(view, 'alpha', 'invitation');
    });

    it('comment threads', async () => {
      const alpha = await world.as('alpha').get(`/api/rfqs/${rfq1}/threads/${id(world.suppliers.alpha)}/comments`).expect(200);
      expect(alpha.body.map((c: { body: string }) => c.body)).toEqual([CANARY.alpha.comment, 'Buyer reply to Alpha only']);
      const bravo = await world.as('bravo').get(`/api/rfqs/${rfq1}/threads/${id(world.suppliers.bravo)}/comments`).expect(200);
      expect(bravo.body.map((c: { body: string }) => c.body)).toEqual([CANARY.bravo.comment]);
      // The buyer sees each supplier's thread separately.
      const threads = await world.as('buyer').get(`/api/rfqs/${rfq1}/threads`).expect(200);
      expect(threads.body.map((t: { supplierName: string; comments: number }) => [t.supplierName, t.comments])).toEqual([
        ['Alpha Castings', 2],
        ['Bravo Machining', 1],
      ]);
    });
  });

  describe('another supplier\'s id in the URL is answered like an id that does not exist', () => {
    it('quote file download', async () => {
      await world.as('alpha').get(`/api/files/${owned.alpha.fileId}/download`).expect(200);
      const res = await world.as('bravo').get(`/api/files/${owned.alpha.fileId}/download`).expect(404);
      const missing = await world.as('bravo').get(`/api/files/${'0'.repeat(24)}/download`).expect(404);
      // Identical answers: Bravo cannot tell "exists but not yours" from "does not exist".
      expect(res.body).toEqual(missing.body);
    });

    it('comment thread: read and write', async () => {
      const url = `/api/rfqs/${rfq1}/threads/${id(world.suppliers.alpha)}/comments`;
      await world.as('bravo').get(url).expect(404);
      await world.as('bravo').post(url, { partId: id(world.part), body: 'Bravo writing into Alpha thread' }).expect(404);
      expect(await world.ctx.c.comments.countDocuments({ supplierId: world.suppliers.alpha._id })).toBe(2);
    });

    it('an RFQ the supplier was not invited to', async () => {
      for (const who of ['alpha', 'bravo', 'charlie'] as const) {
        await world.as(who).get(`/api/supplier/invitations/${rfq2}`).expect(404);
        await world.as(who).get(`/api/supplier/invitations/${rfq2}/quotes`).expect(404);
        await world.as(who).upload(`/api/supplier/invitations/${rfq2}/quotes`).expect(404);
        await world.as(who).get(`/api/rfqs/${rfq2}/threads/${id(world.suppliers[who])}/comments`).expect(404);
        await world.as(who).post(`/api/rfqs/${rfq2}/threads/${id(world.suppliers[who])}/comments`, { partId: id(world.part), body: 'x' }).expect(404);
      }
      expect(await world.ctx.c.quoteVersions.countDocuments({ rfqId: { $exists: true }, supplierId: { $ne: world.suppliers.echo._id } })).toBe(2);
    });

    it('the part and its 3D model: only suppliers invited to an RFQ for that part', async () => {
      const partUrl = `/api/parts/${id(world.part)}`;
      await world.as('alpha').get(partUrl).expect(200);
      const model = await world.as('alpha').get(`${partUrl}/model?lod=preview`).expect(200);
      expect(model.headers['content-type']).toBe('model/gltf-binary');
      expect(model.headers['cache-control']).toContain('private');
      await world.as('charlie').get(partUrl).expect(404);
      await world.as('charlie').get(`${partUrl}/model`).expect(404);
      await world.as('delta').get(`${partUrl}/model`).expect(404);
      await world.anonymous.get(`${partUrl}/model`).expect(401);
    });
  });

  describe('ids in the request body cannot widen access', () => {
    it('a comment is filed under the caller, whatever supplierId the body carries', async () => {
      const res = await world
        .as('bravo')
        .post(`/api/rfqs/${rfq1}/threads/${id(world.suppliers.bravo)}/comments`, {
          partId: id(world.part),
          body: 'Bravo with a forged supplierId',
          supplierId: id(world.suppliers.alpha),
          authorRole: 'buyer',
          authorName: 'Forged Buyer',
        } as object)
        .expect(201);
      expect(res.body).toMatchObject({ supplierId: id(world.suppliers.bravo), author: { role: 'supplier', name: world.users.bravo.name } });
      expect(await world.ctx.c.comments.countDocuments({ supplierId: world.suppliers.alpha._id })).toBe(2);
    });

    it('an upload is filed under the caller, whatever form fields come with it', async () => {
      const res = await request(world.app)
        .post(`/api/supplier/invitations/${rfq1}/quotes`)
        .set('Authorization', `Bearer ${world.tokens.bravo}`)
        .field('supplierId', id(world.suppliers.alpha))
        .field('rfqId', rfq2)
        .attach('file', FAKE_WORKBOOK, 'forged.xlsx')
        .expect(202);
      const stored = await world.ctx.c.quoteVersions.findOne({ version: res.body.version, supplierId: world.suppliers.bravo._id, rfqId: { $exists: true } });
      expect(stored?.rfqId.toHexString()).toBe(rfq1);
      expect(await world.ctx.c.quoteVersions.countDocuments({ supplierId: world.suppliers.alpha._id })).toBe(1);
      await world.scheduler.extraction.pump();
    });

    it('operator objects are rejected before they reach a query', async () => {
      const login = await world.anonymous.post('/api/auth/login', { email: { $ne: null }, password: { $ne: null } } as object).expect(400);
      expect(login.body.error.code).toBe('VALIDATION_ERROR');
      await world.as('bravo').get(`/api/files/${encodeURIComponent('{"$ne":null}')}/download`).expect(400);
      await world.as('bravo').get('/api/supplier/invitations/[object%20Object]').expect(400);
    });
  });

  describe('staff routes are closed to suppliers even with valid ids', () => {
    it.each([
      ['get', (): string => `/api/rfqs/${rfq1}`],
      ['get', (): string => `/api/rfqs/${rfq1}/comparison`],
      ['get', (): string => `/api/rfqs/${rfq1}/threads`],
      ['get', (): string => `/api/rfqs/${rfq1}/suppliers/${id(world.suppliers.alpha)}/quote-versions`],
      ['get', (): string => '/api/suppliers'],
      ['get', (): string => '/api/rfqs'],
      ['get', (): string => '/api/approvals'],
      ['get', (): string => '/api/audit'],
      ['post', (): string => `/api/quote-versions/${owned.alpha.versionId}/confirm`],
      ['patch', (): string => `/api/quote-versions/${owned.bravo.versionId}/review`],
      ['post', (): string => `/api/suppliers/${id(world.suppliers.alpha)}/transitions`],
    ] as const)('%s %s', async (method, url) => {
      const res = await world.as('bravo')[method](url()).expect(403);
      expectNoLeak(res.body, 'bravo', url());
    });
  });

  it('sweep: Bravo calls every registered route with other suppliers\' ids and never sees their data', async () => {
    // Candidate values for each kind of path parameter, all belonging to someone else.
    const ids = {
      rfqId: [rfq1, rfq2],
      supplierId: [id(world.suppliers.alpha), id(world.suppliers.echo)],
      id: [owned.alpha.fileId, owned.alpha.versionId, owned.echo.fileId, owned.echo.versionId, rfq1, rfq2, id(world.suppliers.alpha), id(world.part)],
    };
    let calls = 0;
    for (const route of world.routes) {
      const params = [...route.path.matchAll(/:(\w+)/g)].map((m) => m[1] as keyof typeof ids);
      // Every combination of candidate values for this route's parameters.
      const combos = params.reduce<Record<string, string>[]>(
        (acc, name) => acc.flatMap((partial) => ids[name].map((value) => ({ ...partial, [name]: value }))),
        [{}],
      );
      for (const combo of combos) {
        const url = `/api${route.path.replace(/:(\w+)/g, (_, name: string) => combo[name] ?? '')}`;
        // Writes that would change Bravo's own state are fine to attempt: the body is empty or invalid.
        const res = await world.as('bravo')[route.method === 'delete' ? 'post' : route.method](url);
        calls += 1;
        expectNoLeak(res.text, 'bravo', `${route.method.toUpperCase()} ${url}`);
        // A route parameterised by a foreign supplier id never succeeds.
        if (combo.supplierId) expect(res.status, `${route.method.toUpperCase()} ${url}`).toBeGreaterThanOrEqual(400);
      }
    }
    expect(calls).toBeGreaterThan(world.routes.length);
  });

  it('a blocked supplier keeps read access to its own data but can change nothing', async () => {
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'block' }).expect(200);
    await world.as('echo').get(`/api/supplier/invitations/${rfq2}/quotes`).expect(200);
    const upload = await world.as('echo').upload(`/api/supplier/invitations/${rfq2}/quotes`).expect(403);
    expect(upload.body.error.code).toBe('SUPPLIER_BLOCKED');
    await world.as('echo').post(`/api/rfqs/${rfq2}/threads/${id(world.suppliers.echo)}/comments`, { partId: id(world.part), body: 'x' }).expect(403);
    await world.as('manager').post(`/api/suppliers/${id(world.suppliers.echo)}/transitions`, { event: 'unblock' }).expect(200);
  });

  it('a forged or stale token is refused, and a deactivated account stops working at once', async () => {
    await world.anonymous.get('/api/supplier/invitations').expect(401);
    await request(world.app).get('/api/supplier/invitations').set('Authorization', 'Bearer not-a-token').expect(401);
    // A structurally valid token signed with another key.
    const { TokenService } = await import('../../src/auth/tokens.js');
    const forged = await new TokenService('another-secret-with-at-least-32-characters!', 1).sign(id(world.users.buyer));
    await request(world.app).get('/api/rfqs').set('Authorization', `Bearer ${forged}`).expect(401);

    await world.ctx.c.users.updateOne({ _id: world.users.charlie._id }, { $set: { active: false } });
    await world.as('charlie').get('/api/supplier/invitations').expect(401);
    await world.ctx.c.users.updateOne({ _id: world.users.charlie._id }, { $set: { active: true } });
  });

  describe('the egress guard catches a leak the queries missed', () => {
    it('blocks a response that carries another supplier\'s id, and records it', async () => {
      // A deliberately broken route, registered through the same policy wrapper as real ones.
      const router = new PolicyRouter(world.ctx);
      router.get('/leaky', ANY_USER, 'test only', (_req, res) => {
        res.json({ rows: [{ supplierId: id(world.suppliers.alpha), total: CANARY.alpha.total }] });
      });
      router.get('/fine', ANY_USER, 'test only', (req, res) => {
        res.json({ rows: [{ supplierId: req.auth.supplierId?.toHexString(), total: 1 }] });
      });
      const leaky = express().use('/api', router.router);

      const blocked = await request(leaky).get('/api/leaky').set('Authorization', `Bearer ${world.tokens.bravo}`).expect(500);
      expect(blocked.body).toEqual({ error: { code: 'ISOLATION_GUARD', message: expect.any(String) } });
      expectNoLeak(blocked.text, 'bravo', 'leaky route');

      // The owner and staff are not affected, and a correct payload passes untouched.
      await request(leaky).get('/api/leaky').set('Authorization', `Bearer ${world.tokens.alpha}`).expect(200);
      await request(leaky).get('/api/leaky').set('Authorization', `Bearer ${world.tokens.buyer}`).expect(200);
      await request(leaky).get('/api/fine').set('Authorization', `Bearer ${world.tokens.bravo}`).expect(200);

      await expect.poll(() => world.ctx.c.audit.countDocuments({ action: 'security.egress_blocked' })).toBe(1);
      const entry = await world.ctx.c.audit.findOne({ action: 'security.egress_blocked' });
      expect(entry).toMatchObject({ supplierId: id(world.suppliers.bravo), data: { foreignSupplierId: id(world.suppliers.alpha) } });
    });
  });

  describe('the live channel', () => {
    let server: Server;
    let sockets: ReturnType<typeof attachWebSocket>;
    let url: string;
    const received: Record<string, { type: string; supplierId: string | null }[]> = { buyer: [], alpha: [], bravo: [] };
    const open: WebSocket[] = [];

    const connect = (who: 'buyer' | 'alpha' | 'bravo') =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(url);
        open.push(socket);
        socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: world.tokens[who] })));
        socket.on('message', (raw) => {
          const message = JSON.parse(raw.toString()) as { type: string; supplierId: string | null };
          if (message.type === 'ready') resolve();
          else received[who]?.push(message);
        });
        socket.on('error', reject);
      });

    beforeAll(async () => {
      server = createServer(world.app);
      sockets = attachWebSocket(server, world.ctx);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
      await Promise.all([connect('buyer'), connect('alpha'), connect('bravo')]);
    });
    afterAll(async () => {
      for (const socket of open) socket.terminate();
      sockets.close();
      await new Promise((resolve) => server.close(resolve));
    });

    it('tells the buyer and the uploading supplier about an upload, and tells the competitor nothing', async () => {
      await world.as('alpha').upload(`/api/supplier/invitations/${rfq1}/quotes`).expect(202);
      await world.scheduler.extraction.pump();
      await expect.poll(() => received.buyer?.filter((m) => m.type === 'quote.updated').length).toBeGreaterThanOrEqual(2);
      await expect.poll(() => received.alpha?.filter((m) => m.type === 'quote.updated').length).toBeGreaterThanOrEqual(2);
      expect(received.alpha?.every((m) => m.supplierId === null || m.supplierId === id(world.suppliers.alpha))).toBe(true);
      // Give a stray message time to arrive before asserting silence.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(received.bravo).toEqual([]);
    });

    it('keeps a buyer correction between staff', async () => {
      const comparison = await world.as('buyer').get(`/api/rfqs/${rfq1}/comparison`).expect(200);
      const alpha = comparison.body.suppliers.find((s: { supplierId: string }) => s.supplierId === id(world.suppliers.alpha));
      const before = { buyer: received.buyer?.length ?? 0, alpha: received.alpha?.length ?? 0 };
      await world
        .as('buyer')
        .patch(`/api/quote-versions/${alpha.current.id}/review`, { target: { kind: 'money', partNumber: 'TP-001', field: 'material' }, action: 'correct', value: 11 })
        .expect(200);
      await expect.poll(() => received.buyer?.length ?? 0).toBeGreaterThan(before.buyer);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(received.alpha?.length).toBe(before.alpha);
      expect(received.bravo).toEqual([]);
    });

    it('drops a connection that does not authenticate', async () => {
      const closed = await new Promise<number>((resolve) => {
        const socket = new WebSocket(url);
        socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: 'nope' })));
        socket.on('close', (code) => resolve(code));
      });
      expect(closed).toBe(4401);
      expect(sockets.clientCount()).toBe(3);
    });
  });
});
