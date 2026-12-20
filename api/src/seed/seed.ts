import { randomUUID } from 'node:crypto';
import { copyFile, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ObjectId, type Collection, type Document } from 'mongodb';
import type { AuthContext } from '../auth/context.js';
import { hashPassword } from '../auth/passwords.js';
import type { AppContext } from '../context.js';
import type { SupplierState } from '../domain/supplierStateMachine.js';
import { decideApproval } from '../services/approvals.js';
import { addComment } from '../services/comments.js';
import { submitQuote } from '../services/quotes.js';
import { createRfq, sendRfq } from '../services/rfqs.js';
import type { Locale, PartDoc, PinAnchor, Role, SupplierDoc, UserDoc } from '../types.js';

/**
 * Demo data: one buyer, one manager, four suppliers in the four states, one part with a 3D model,
 * and one RFQ already sent to two suppliers with a quote each.
 *
 * Master data (users, suppliers, the part) is inserted as an import. Everything after that goes
 * through the same services the API uses: the RFQ is created, approved and sent, and the quotes are
 * uploaded, by the seeded users. So the audit trail of a fresh install already tells a true story,
 * and nothing in the database got there behind the state machines' backs.
 */
export const DEMO_PASSWORD = 'demo-portal';

interface ModelManifest {
  version: string;
  lods: PartDoc['model']['lods'];
  source: PartDoc['model']['source'];
  /** Points on the model surface, computed from the geometry by scripts/optimize-model.mjs. */
  samplePins: Record<string, Omit<PinAnchor, 'modelVersion'>>;
}

const SUPPLIERS: { key: string; name: string; country: string; state: SupplierState; blockedFrom?: SupplierState; sites: SupplierDoc['sites']; user: { email: string; name: string; locale: Locale } }[] = [
  {
    key: 'kestrel',
    name: 'Kestrel Castings GmbH',
    country: 'DE',
    state: 'active',
    sites: [
      { name: 'Plant Stuttgart', country: 'DE', code: 'S10001-01' },
      { name: 'Plant Brno', country: 'CZ', code: 'S10001-02' },
    ],
    user: { email: 'sales@kestrel-castings.example', name: 'Kai Brandt', locale: 'en' },
  },
  {
    key: 'nagara',
    name: 'Nagara Precision Co., Ltd.',
    country: 'JP',
    state: 'approved',
    sites: [{ name: 'Gifu Works', country: 'JP', code: 'S10002-01' }],
    user: { email: 'quotes@nagara-precision.example', name: 'Yuki Tanaka', locale: 'ja' },
  },
  {
    key: 'solvik',
    name: 'Solvik Gears AS',
    country: 'NO',
    state: 'candidate',
    sites: [{ name: 'Drammen', country: 'NO' }],
    user: { email: 'info@solvik-gears.example', name: 'Ingrid Solvik', locale: 'en' },
  },
  {
    key: 'harrow',
    name: 'Harrow Forge Ltd',
    country: 'GB',
    state: 'blocked',
    blockedFrom: 'approved',
    sites: [{ name: 'Sheffield', country: 'GB', code: 'S10003-01' }],
    user: { email: 'office@harrow-forge.example', name: 'Tom Harrow', locale: 'en' },
  },
];

const COMMODITY = 'Body and exterior';

export async function isSeeded(ctx: AppContext): Promise<boolean> {
  return (await ctx.c.users.estimatedDocumentCount()) > 0;
}

export async function seedDemoData(ctx: AppContext): Promise<void> {
  const now = ctx.clock.now();
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const user = (email: string, name: string, role: Role, locale: Locale, supplierId?: ObjectId): UserDoc => ({
    _id: new ObjectId(),
    email,
    name,
    role,
    locale,
    passwordHash,
    active: true,
    createdAt: now,
    ...(supplierId ? { supplierId } : {}),
  });

  const buyer = user('buyer@oem.example', 'Bea Lindqvist', 'buyer', 'en');
  const manager = user('manager@oem.example', 'Marek Osei', 'manager', 'en');
  const suppliers = SUPPLIERS.map((s) => ({
    key: s.key,
    doc: {
      _id: new ObjectId(),
      name: s.name,
      country: s.country,
      state: s.state,
      ...(s.blockedFrom ? { blockedFrom: s.blockedFrom } : {}),
      commodities: [COMMODITY],
      sites: s.sites,
      version: 1,
      createdAt: now,
      updatedAt: now,
    } satisfies SupplierDoc,
    user: s.user,
  }));
  const supplierUsers = suppliers.map((s) => user(s.user.email, s.user.name, 'supplier', s.user.locale, s.doc._id));

  const manifest = JSON.parse(await readFile(path.join(ctx.config.ASSETS_DIR, 'models', 'manifest.json'), 'utf8')) as ModelManifest;
  const part: PartDoc = {
    _id: new ObjectId(),
    partNumber: 'CV-100-A',
    name: 'Concept vehicle, body and chassis assembly',
    revision: 'C',
    commodity: COMMODITY,
    description: 'Demo part requirement. The model stands in for a CAD export held in PLM.',
    material: 'Aluminium, steel, glass and polymer',
    annualVolume: 12_000,
    model: { version: manifest.version, lods: manifest.lods, source: manifest.source },
  };

  await ctx.audit.transaction(async (tx) => {
    const { session } = tx;
    await ctx.c.users.insertMany([buyer, manager, ...supplierUsers], { session });
    await ctx.c.suppliers.insertMany(suppliers.map((s) => s.doc), { session });
    await ctx.c.parts.insertOne(part, { session });
    // Site codes S10001 to S10003 are taken by the imported suppliers.
    await ctx.c.counters.updateOne({ _id: 'supplierCode' }, { $set: { seq: 3 } }, { upsert: true, session });
    for (const s of suppliers) {
      tx.audit({
        actor: { kind: 'system', name: 'seed' },
        action: 'supplier.imported',
        entity: { type: 'supplier', id: s.doc._id.toHexString() },
        supplierId: s.doc._id.toHexString(),
        data: { name: s.doc.name, state: s.doc.state },
      });
    }
  });

  const authOf = (u: UserDoc): AuthContext => ({
    userId: u._id,
    email: u.email,
    name: u.name,
    role: u.role,
    locale: u.locale,
    ...(u.supplierId ? { supplierId: u.supplierId } : {}),
  });
  const bySupplierKey = (key: string) => {
    const index = suppliers.findIndex((s) => s.key === key);
    const supplier = suppliers[index];
    const supplierUser = supplierUsers[index];
    if (!supplier || !supplierUser) throw new Error(`Seed supplier ${key} missing`);
    return { supplier: supplier.doc, auth: authOf(supplierUser) };
  };
  const kestrel = bySupplierKey('kestrel');
  const nagara = bySupplierKey('nagara');

  // One RFQ, taken through its life cycle by the seeded buyer and manager.
  const created = await createRfq(ctx, authOf(buyer), {
    partId: part._id,
    currency: 'EUR',
    quantity: part.annualVolume,
    supplierIds: [kestrel.supplier._id, nagara.supplier._id],
    submit: true,
  });
  const rfqId = new ObjectId(created.id);
  const pending = created.approvals.find((a) => a.status === 'pending');
  if (!pending) throw new Error('Seed: bid list approval was not created');
  await decideApproval(ctx, authOf(manager), new ObjectId(pending.id), 'approve');
  await sendRfq(ctx, authOf(buyer), rfqId);

  // Two quotes, uploaded by the suppliers through the real upload path. Extraction runs when the
  // document service is up: on first start the reviewer watches these go from queued to extracted.
  await seedQuote(ctx, kestrel.auth, rfqId, 'sample-1-clean.xlsx');
  await seedQuote(ctx, nagara.auth, rfqId, 'sample-3-missing-inconsistent.xlsx');

  // Pinned comments: one thread per supplier.
  const pin = (name: string): PinAnchor | undefined => {
    const anchor = manifest.samplePins[name];
    return anchor ? { ...anchor, modelVersion: manifest.version } : undefined;
  };
  await addComment(ctx, authOf(buyer), rfqId, kestrel.supplier._id, {
    partId: part._id,
    body: 'Please confirm the hood outer panel gauge you quoted against. The requirement is 1.2 mm.',
    anchor: pin('hood'),
  });
  await addComment(ctx, kestrel.auth, rfqId, kestrel.supplier._id, {
    partId: part._id,
    body: 'Quoted at 1.2 mm aluminium 6016. Tooling assumes a single draw die.',
    anchor: pin('hood'),
  });
  await addComment(ctx, nagara.auth, rfqId, nagara.supplier._id, {
    partId: part._id,
    body: 'Is the brake disc within our scope of supply, or free issue?',
    anchor: pin('brakeDisc'),
  });

  ctx.log.info({ users: 2 + supplierUsers.length, suppliers: suppliers.length, rfq: created.number }, 'demo data seeded');
}

async function seedQuote(ctx: AppContext, auth: AuthContext, rfqId: ObjectId, sample: string): Promise<void> {
  const source = path.join(ctx.config.SAMPLES_DIR, sample);
  if (!(await stat(source).catch(() => null))) {
    ctx.log.warn({ source }, 'sample workbook not found; seeded RFQ starts without this quote');
    return;
  }
  const tmpPath = path.join(ctx.files.tmpDir, randomUUID());
  await copyFile(source, tmpPath);
  await submitQuote(ctx, auth, rfqId, { tmpPath, originalName: sample, arrivedAt: ctx.clock.now() });
}

/** Demo mode only: empty every collection and the file store, then seed again. */
export async function resetDemoData(ctx: AppContext): Promise<void> {
  for (const collection of Object.values(ctx.c) as unknown as Collection<Document>[]) await collection.deleteMany({});
  // The file store may be a mounted volume, so empty it instead of removing the directory itself.
  for (const entry of await readdir(ctx.config.FILES_DIR).catch(() => [])) {
    await rm(path.join(ctx.config.FILES_DIR, entry), { recursive: true, force: true });
  }
  await ctx.files.init();
  await ctx.clock.load();
  await seedDemoData(ctx);
}
