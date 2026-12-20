import { MongoClient, type Collection, type Db, type Document } from 'mongodb';
import { RFQ_STATUSES } from './domain/rfqStateMachine.js';
import { SUPPLIER_STATES } from './domain/supplierStateMachine.js';
import type {
  ApprovalDoc,
  AuditDoc,
  AuditHeadDoc,
  AwardDoc,
  CommentDoc,
  CounterDoc,
  FileDoc,
  InvitationDoc,
  NotificationDoc,
  PartDoc,
  QuoteVersionDoc,
  RfqDoc,
  SettingDoc,
  SupplierDoc,
  UserDoc,
} from './types.js';

export interface Collections {
  users: Collection<UserDoc>;
  suppliers: Collection<SupplierDoc>;
  parts: Collection<PartDoc>;
  rfqs: Collection<RfqDoc>;
  approvals: Collection<ApprovalDoc>;
  invitations: Collection<InvitationDoc>;
  quoteVersions: Collection<QuoteVersionDoc>;
  files: Collection<FileDoc>;
  comments: Collection<CommentDoc>;
  awards: Collection<AwardDoc>;
  audit: Collection<AuditDoc>;
  auditHead: Collection<AuditHeadDoc>;
  notifications: Collection<NotificationDoc>;
  settings: Collection<SettingDoc>;
  counters: Collection<CounterDoc>;
}

export interface Database {
  client: MongoClient;
  db: Db;
  c: Collections;
  close(): Promise<void>;
}

const COLLECTION_NAMES: Record<keyof Collections, string> = {
  users: 'users',
  suppliers: 'suppliers',
  parts: 'parts',
  rfqs: 'rfqs',
  approvals: 'approvals',
  invitations: 'invitations',
  quoteVersions: 'quoteVersions',
  files: 'files',
  comments: 'comments',
  awards: 'awards',
  audit: 'audit',
  auditHead: 'auditHead',
  notifications: 'notifications',
  settings: 'settings',
  counters: 'counters',
};

/**
 * The database refuses a state outside the machine's vocabulary even if application code is wrong.
 * The transition rules themselves live in domain/*StateMachine.ts.
 */
const VALIDATORS: Partial<Record<keyof Collections, Document>> = {
  suppliers: { $jsonSchema: { bsonType: 'object', required: ['state'], properties: { state: { enum: [...SUPPLIER_STATES] } } } },
  rfqs: { $jsonSchema: { bsonType: 'object', required: ['status'], properties: { status: { enum: [...RFQ_STATUSES] } } } },
};

export async function connectDatabase(url: string, dbName: string, waitMs = 60_000): Promise<Database> {
  const client = new MongoClient(url, {
    serverSelectionTimeoutMS: 5_000,
    appName: 'supplier-portal-api',
    // An absent optional field stays absent instead of being stored as null.
    ignoreUndefined: true,
  });
  const deadline = Date.now() + waitMs;
  // A fresh replica set needs a few seconds to elect its primary; wait for it instead of crashing.
  for (;;) {
    try {
      await client.connect();
      await client.db(dbName).command({ ping: 1 });
      break;
    } catch (err) {
      if (Date.now() > deadline) {
        await client.close().catch(() => undefined);
        throw new Error(`MongoDB not reachable at ${redact(url)}: ${(err as Error).message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  const db = client.db(dbName);
  const c = Object.fromEntries(
    Object.entries(COLLECTION_NAMES).map(([key, name]) => [key, db.collection(name)]),
  ) as unknown as Collections;
  return { client, db, c, close: () => client.close() };
}

function redact(url: string): string {
  return url.replace(/\/\/[^@/]+@/, '//***@');
}

/** Creates collections, validators and indexes. Safe to run on every start. */
export async function ensureSchema({ db, c }: Database): Promise<void> {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((x) => x.name));
  for (const [key, name] of Object.entries(COLLECTION_NAMES) as [keyof Collections, string][]) {
    // Collections are created up front so that no transaction has to create one implicitly.
    if (!existing.has(name)) await db.createCollection(name);
    const validator = VALIDATORS[key];
    if (validator) await db.command({ collMod: name, validator, validationLevel: 'strict', validationAction: 'error' });
  }

  await Promise.all([
    c.users.createIndex({ email: 1 }, { unique: true }),
    c.suppliers.createIndex({ state: 1, name: 1 }),
    c.parts.createIndex({ partNumber: 1 }, { unique: true }),

    // RFQ list (newest first), and the scheduler's "sent and due" scans.
    c.rfqs.createIndex({ number: 1 }, { unique: true }),
    c.rfqs.createIndex({ createdAt: -1 }),
    c.rfqs.createIndex({ status: 1, deadline: 1 }),

    // Manager inbox and the escalation scan.
    c.approvals.createIndex({ status: 1, dueAt: 1 }),
    c.approvals.createIndex({ rfqId: 1, type: 1, requestedAt: -1 }),

    // Tenant-owned collections lead with supplierId, the key every supplier query carries.
    c.invitations.createIndex({ rfqId: 1, supplierId: 1 }, { unique: true }),
    c.invitations.createIndex({ supplierId: 1, invitedAt: -1 }),
    c.quoteVersions.createIndex({ rfqId: 1, supplierId: 1, version: 1 }, { unique: true }),
    c.quoteVersions.createIndex({ supplierId: 1, rfqId: 1, version: -1 }),
    // Extraction queue: oldest runnable job first.
    c.quoteVersions.createIndex({ status: 1, 'job.nextAttemptAt': 1 }),
    c.files.createIndex({ supplierId: 1, rfqId: 1 }),
    c.comments.createIndex({ rfqId: 1, supplierId: 1, createdAt: 1 }),
    c.awards.createIndex({ rfqId: 1, recommendedAt: -1 }),

    c.audit.createIndex({ seq: 1 }, { unique: true }),
    c.audit.createIndex({ 'entity.type': 1, 'entity.id': 1, seq: 1 }),
    c.audit.createIndex({ rfqId: 1, seq: 1 }),

    c.notifications.createIndex({ supplierId: 1, createdAt: -1 }),
    c.notifications.createIndex({ role: 1, createdAt: -1 }),
  ]);
}
