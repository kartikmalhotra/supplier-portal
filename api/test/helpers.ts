import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Express } from 'express';
import { ObjectId } from 'mongodb';
import { pino } from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/passwords.js';
import { loadConfig } from '../src/config.js';
import { createContext, type AppContext } from '../src/context.js';
import { connectDatabase, ensureSchema, type Database } from '../src/db.js';
import type { SupplierState } from '../src/domain/supplierStateMachine.js';
import type { RouteEntry } from '../src/http/policy.js';
import type { DocumentService, ExtractionRequest, ExtractionResult } from '../src/services/documentService.js';
import { Scheduler } from '../src/services/scheduler.js';
import type { PartDoc, Role, SupplierDoc, UserDoc } from '../src/types.js';

/**
 * Integration tests run against a real MongoDB replica set (transactions need one).
 * `docker compose --profile test run --rm api-test` provides it; outside Docker, set MONGO_URL.
 */
const MONGO_URL = process.env.MONGO_URL ?? 'mongodb://localhost:27017/?replicaSet=rs0&directConnection=true';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const TEST_PASSWORD = 'test-password';
export const PART_NUMBER = 'TP-001';

/** Five supplier companies: one in each state, plus a second eligible one that tests leave uninvited. */
const SUPPLIER_FIXTURES = {
  alpha: { name: 'Alpha Castings', state: 'approved' },
  bravo: { name: 'Bravo Machining', state: 'active' },
  charlie: { name: 'Charlie Candidate', state: 'candidate' },
  delta: { name: 'Delta Blocked', state: 'blocked' },
  echo: { name: 'Echo Outsider', state: 'approved' },
} as const satisfies Record<string, { name: string; state: SupplierState }>;

export type SupplierKey = keyof typeof SUPPLIER_FIXTURES;
export type UserKey = 'buyer' | 'manager' | SupplierKey;

export class StubDocumentService implements DocumentService {
  calls: ExtractionRequest[] = [];
  /** Answers handed out in order; when empty, `fallback` is used. */
  queue: (ExtractionResult | Error)[] = [];
  fallback: ExtractionResult = extraction();
  up = true;

  async extract(req: ExtractionRequest): Promise<ExtractionResult> {
    this.calls.push(req);
    await (await req.file()).arrayBuffer();
    const next = this.queue.shift() ?? this.fallback;
    if (next instanceof Error) throw next;
    return next;
  }

  async healthy(): Promise<boolean> {
    return this.up;
  }
}

type FieldSpec = number | null | { value: number | null; raw?: string; confidence?: number; reasons?: { code: string; message: string }[] };

/** Builds a document-service answer. Defaults to a clean quote: 10 + 5 + 3 + 2 + 1 + 4 = 25 EUR. */
export function extraction(
  fields: Partial<Record<'material' | 'process' | 'overhead' | 'tooling' | 'logistics' | 'margin' | 'total', FieldSpec>> = {},
  options: { currency?: string; currencyReasons?: { code: string; message: string }[]; partNumber?: string } = {},
): ExtractionResult {
  const defaults = { material: 10, process: 5, overhead: 3, tooling: 2, logistics: 1, margin: 4, total: 25 };
  const field = (name: keyof typeof defaults) => {
    const spec = fields[name] === undefined ? defaults[name] : fields[name];
    const full = typeof spec === 'object' && spec !== null ? spec : { value: spec };
    const reasons = full.reasons ?? (full.value === null ? [{ code: 'MISSING_VALUE', message: `${name} is empty.` }] : []);
    return {
      value: full.value,
      raw: full.raw ?? null,
      confidence: full.confidence ?? (reasons.length ? 0.2 : 0.99),
      reasons,
      source: { sheet: 'Cost Breakdown', cell: 'C9', header: name },
    };
  };
  const built = {
    material: field('material'),
    process: field('process'),
    overhead: field('overhead'),
    tooling: field('tooling'),
    logistics: field('logistics'),
    margin: field('margin'),
    total: field('total'),
  };
  const currencyReasons = options.currencyReasons ?? [];
  const flagged = Object.values(built).filter((f) => f.reasons.length > 0).length + (currencyReasons.length ? 1 : 0);
  return {
    engine: { name: 'stub', version: '0' },
    sheet: 'Cost Breakdown',
    currency: { value: options.currency ?? 'EUR', raw: null, confidence: currencyReasons.length ? 0.3 : 0.99, reasons: currencyReasons, source: null },
    lines: [{ partNumber: options.partNumber ?? PART_NUMBER, row: 9, fields: built }],
    documentFlags: [],
    unmappedColumns: [],
    summary: { lines: 1, fields: 8, flagged },
  };
}

export interface World {
  ctx: AppContext;
  app: Express;
  routes: RouteEntry[];
  scheduler: Scheduler;
  docsvc: StubDocumentService;
  users: Record<UserKey, UserDoc>;
  suppliers: Record<SupplierKey, SupplierDoc>;
  part: PartDoc;
  tokens: Record<UserKey, string>;
  /** A supertest client that signs every request as `who`. */
  as(who: UserKey): Client;
  anonymous: Client;
  close(): Promise<void>;
}

export interface Client {
  get(url: string): request.Test;
  post(url: string, body?: object): request.Test;
  put(url: string, body?: object): request.Test;
  patch(url: string, body?: object): request.Test;
  upload(url: string, content?: Buffer, fileName?: string): request.Test;
}

function client(app: Express, token?: string): Client {
  const sign = (test: request.Test) => (token ? test.set('Authorization', `Bearer ${token}`) : test);
  return {
    get: (url) => sign(request(app).get(url)),
    post: (url, body) => sign(request(app).post(url)).send(body ?? {}),
    put: (url, body) => sign(request(app).put(url)).send(body ?? {}),
    patch: (url, body) => sign(request(app).patch(url)).send(body ?? {}),
    upload: (url, content = FAKE_WORKBOOK, fileName = 'quote.xlsx') => sign(request(app).post(url)).attach('file', content, fileName),
  };
}

/** Starts like a ZIP archive, which is all the upload gate checks; the stub document service ignores the rest. */
export const FAKE_WORKBOOK = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('not a real workbook')]);

export async function createWorld(): Promise<World> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'portal-test-'));
  const assetsDir = path.join(scratch, 'assets');
  await mkdir(path.join(assetsDir, 'models'), { recursive: true });
  await writeFile(path.join(assetsDir, 'models', 'tp-001.full.glb'), 'glTF-full-model-bytes');
  await writeFile(path.join(assetsDir, 'models', 'tp-001.preview.glb'), 'glTF-preview');
  await writeFile(
    path.join(assetsDir, 'models', 'manifest.json'),
    JSON.stringify({
      version: 'testmodel1',
      lods: { preview: { file: 'tp-001.preview.glb', bytes: 12, triangles: 100 }, full: { file: 'tp-001.full.glb', bytes: 21, triangles: 1000 } },
      source: { title: 'Test model', author: 'Tests', licence: 'CC0-1.0', url: 'https://example.com', changes: 'none' },
      samplePins: {
        hood: { nodePath: 'Body/Hood', localPosition: [0, 1, 0], localNormal: [0, 1, 0], modelPosition: [0, 1, 0] },
        brakeDisc: { nodePath: 'Wheel/Disc', localPosition: [1, 0, 0], localNormal: [1, 0, 0], modelPosition: [1, 0, 0] },
      },
    }),
  );

  const config = loadConfig({
    NODE_ENV: 'test',
    MONGO_URL,
    MONGO_DB: `portal_test_${process.pid}_${randomBytes(4).toString('hex')}`,
    TOKEN_SECRET: 'test-token-secret-with-at-least-32-characters',
    DOCSVC_TOKEN: 'test-docsvc-token-0123456789',
    FILES_DIR: path.join(scratch, 'files'),
    ASSETS_DIR: assetsDir,
    SAMPLES_DIR: path.join(REPO_ROOT, 'samples'),
    DEMO_MODE: 'true',
    ENABLE_SIM_CLOCK: 'true',
    RUN_JOBS: 'false',
    LOG_LEVEL: 'silent',
    BUSINESS_TIMEZONE: 'Asia/Tokyo',
    BUSINESS_HOLIDAYS: '',
  });

  let database: Database;
  try {
    database = await connectDatabase(config.MONGO_URL, config.MONGO_DB, 5_000);
  } catch (err) {
    throw new Error(
      `Integration tests need a MongoDB replica set. Run them with "docker compose --profile test run --rm api-test" or set MONGO_URL.\n${(err as Error).message}`,
    );
  }
  await ensureSchema(database);
  const docsvc = new StubDocumentService();
  const ctx = await createContext({ config, log: pino({ level: 'silent' }), database, docsvc });
  const scheduler = new Scheduler(ctx);
  // Tests drive the job runner themselves, so an upload must not start it in the background.
  ctx.kickJobs = () => undefined;
  const { app, routes } = createApp(ctx, scheduler);

  const passwordHash = await hashPassword(TEST_PASSWORD);
  const now = ctx.clock.now();
  const makeUser = (key: string, role: Role, supplierId?: ObjectId): UserDoc => ({
    _id: new ObjectId(),
    email: `${key}@test.example`,
    name: `${key[0]?.toUpperCase()}${key.slice(1)} User`,
    role,
    locale: 'en',
    passwordHash,
    active: true,
    createdAt: now,
    ...(supplierId ? { supplierId } : {}),
  });

  const suppliers = Object.fromEntries(
    Object.entries(SUPPLIER_FIXTURES).map(([key, fixture]) => [
      key,
      {
        _id: new ObjectId(),
        name: fixture.name,
        country: 'DE',
        state: fixture.state,
        ...(fixture.state === 'blocked' ? { blockedFrom: 'approved' as const } : {}),
        commodities: ['Test'],
        sites: [{ name: 'Main', country: 'DE' }, { name: 'Second', country: 'PL' }],
        version: 1,
        createdAt: now,
        updatedAt: now,
      } satisfies SupplierDoc,
    ]),
  ) as Record<SupplierKey, SupplierDoc>;

  const users = {
    buyer: makeUser('buyer', 'buyer'),
    manager: makeUser('manager', 'manager'),
    ...Object.fromEntries(Object.entries(suppliers).map(([key, s]) => [key, makeUser(key, 'supplier', s._id)])),
  } as Record<UserKey, UserDoc>;

  const part: PartDoc = {
    _id: new ObjectId(),
    partNumber: PART_NUMBER,
    name: 'Test part',
    revision: 'A',
    commodity: 'Test',
    description: 'Fixture',
    material: 'Steel',
    annualVolume: 1000,
    model: {
      version: 'testmodel1',
      lods: { preview: { file: 'tp-001.preview.glb', bytes: 12, triangles: 100 }, full: { file: 'tp-001.full.glb', bytes: 21, triangles: 1000 } },
      source: { title: 'Test model', author: 'Tests', licence: 'CC0-1.0', url: 'https://example.com', changes: 'none' },
    },
  };

  await ctx.c.suppliers.insertMany(Object.values(suppliers));
  await ctx.c.users.insertMany(Object.values(users));
  await ctx.c.parts.insertOne(part);

  const tokens = Object.fromEntries(
    await Promise.all(Object.entries(users).map(async ([key, u]) => [key, await ctx.tokens.sign(u._id.toHexString())] as const)),
  ) as Record<UserKey, string>;

  return {
    ctx,
    app,
    routes,
    scheduler,
    docsvc,
    users,
    suppliers,
    part,
    tokens,
    as: (who) => client(app, tokens[who]),
    anonymous: client(app),
    close: async () => {
      await scheduler.stop();
      await database.db.dropDatabase();
      await database.close();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

export const id = (doc: { _id: ObjectId }): string => doc._id.toHexString();

/* ------------------------------------------------------------------ flows used by several test files */

/** Buyer creates and submits, manager approves, buyer sends. Returns the RFQ id. */
export async function sendRfqTo(world: World, supplierKeys: SupplierKey[], options: { deadline?: Date } = {}): Promise<string> {
  const created = await world
    .as('buyer')
    .post('/api/rfqs', {
      partId: id(world.part),
      currency: 'EUR',
      supplierIds: supplierKeys.map((key) => id(world.suppliers[key])),
      submit: true,
      ...(options.deadline ? { deadline: options.deadline.toISOString() } : {}),
    })
    .expect(201);
  const rfqId = created.body.id as string;
  const approvalId = created.body.approvals[0].id as string;
  await world.as('manager').post(`/api/approvals/${approvalId}/decision`, { decision: 'approve' }).expect(200);
  await world.as('buyer').post(`/api/rfqs/${rfqId}/send`).expect(200);
  return rfqId;
}

/** Supplier uploads a workbook and the extraction queue is drained. Returns the supplier's view of the new version. */
export async function uploadAndExtract(world: World, who: SupplierKey, rfqId: string, answer?: ExtractionResult | Error) {
  if (answer) world.docsvc.queue.push(answer);
  const uploaded = await world.as(who).upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(202);
  await world.scheduler.extraction.pump();
  return uploaded.body as { id: string; version: number; status: string };
}
