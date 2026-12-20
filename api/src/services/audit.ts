import { createHash } from 'node:crypto';
import { ObjectId, type ClientSession } from 'mongodb';
import type { Clock } from '../clock.js';
import type { Database } from '../db.js';
import type { AuditActor, AuditDoc } from '../types.js';

/**
 * Append-only, hash-chained audit trail.
 *
 * Every business change runs inside `transaction`. The change and its audit entries commit together
 * or not at all, so there is no state change without a record and no record without a change.
 *
 * Each entry stores the hash of the entry before it. Editing, removing or reordering an entry breaks
 * every hash after it, which `verify` reports. The head hash is what gets anchored outside the
 * database in production (see the design document); inside one database the chain is tamper-evident,
 * not tamper-proof.
 */
export const GENESIS_HASH = '0'.repeat(64);

export interface AuditInput {
  actor: AuditActor;
  /** Dotted verb, for example "supplier.state_changed". */
  action: string;
  entity: { type: string; id: string };
  rfqId?: string;
  supplierId?: string;
  data?: Record<string, unknown>;
}

export interface Tx {
  session: ClientSession;
  /** Queues an entry. It is chained and inserted just before the transaction commits. */
  audit(entry: AuditInput): void;
  /** Runs once the transaction has committed: publish events, wake the job runner. */
  afterCommit(fn: () => void): void;
}

export interface ChainReport {
  ok: boolean;
  entries: number;
  headHash: string;
  /** First sequence number whose hash, link or position is wrong. */
  brokenAtSeq?: number;
  problem?: string;
}

export const SYSTEM_ACTOR: AuditActor = { kind: 'system', name: 'scheduler' };

export class AuditLog {
  /** Appends share one chain head, so transactions are serialised in this process. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly database: Database,
    private readonly clock: Clock,
    private readonly onHookError: (err: unknown) => void = () => undefined,
  ) {}

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const run = this.tail.then(() => this.run(fn));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const session = this.database.client.startSession();
    let hooks: (() => void)[] = [];
    try {
      const result = await session.withTransaction(
        async () => {
          // The driver may run this callback again after a transient error: start clean each time.
          const entries: AuditInput[] = [];
          hooks = [];
          const value = await fn({
            session,
            audit: (entry) => void entries.push(entry),
            afterCommit: (hook) => void hooks.push(hook),
          });
          await this.append(entries, session);
          return value;
        },
        { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
      );
      for (const hook of hooks) {
        try {
          hook();
        } catch (err) {
          this.onHookError(err);
        }
      }
      return result;
    } finally {
      await session.endSession();
    }
  }

  private async append(entries: AuditInput[], session: ClientSession): Promise<void> {
    if (entries.length === 0) return;
    const { audit, auditHead } = this.database.c;
    const head = await auditHead.findOne({ _id: 'head' }, { session });
    let seq = head?.seq ?? 0;
    let prevHash = head?.hash ?? GENESIS_HASH;
    const at = this.clock.now();

    const docs: AuditDoc[] = entries.map((entry) => {
      seq += 1;
      const body: AuditBody = {
        seq,
        at,
        actor: toPlain(entry.actor) as AuditActor,
        action: entry.action,
        entity: { type: entry.entity.type, id: entry.entity.id },
        ...(entry.rfqId ? { rfqId: entry.rfqId } : {}),
        ...(entry.supplierId ? { supplierId: entry.supplierId } : {}),
        data: toPlain(entry.data ?? {}) as Record<string, unknown>,
      };
      const hash = hashEntry(prevHash, body);
      const doc: AuditDoc = { _id: new ObjectId(), ...body, prevHash, hash };
      prevHash = hash;
      return doc;
    });

    await audit.insertMany(docs, { session });
    await auditHead.updateOne({ _id: 'head' }, { $set: { seq, hash: prevHash } }, { upsert: true, session });
  }

  /** Recomputes the whole chain. Linear in the number of entries; production verifies in ranges. */
  async verify(): Promise<ChainReport> {
    const { audit, auditHead } = this.database.c;
    let expectedSeq = 0;
    let prevHash = GENESIS_HASH;
    for await (const doc of audit.find({}).sort({ seq: 1 })) {
      expectedSeq += 1;
      const broken = (problem: string): ChainReport => ({
        ok: false,
        entries: expectedSeq - 1,
        headHash: prevHash,
        brokenAtSeq: doc.seq,
        problem,
      });
      if (doc.seq !== expectedSeq) return broken(`Expected sequence ${expectedSeq}, found ${doc.seq}: an entry is missing or out of order.`);
      if (doc.prevHash !== prevHash) return broken('The link to the previous entry does not match.');
      const { _id: _ignored, prevHash: _prev, hash, ...body } = doc;
      if (hashEntry(prevHash, body) !== hash) return broken('The entry content does not match its hash.');
      prevHash = hash;
    }
    const head = await auditHead.findOne({ _id: 'head' });
    const headSeq = head?.seq ?? 0;
    const headHash = head?.hash ?? GENESIS_HASH;
    if (headSeq !== expectedSeq || headHash !== prevHash) {
      return {
        ok: false,
        entries: expectedSeq,
        headHash: prevHash,
        brokenAtSeq: Math.min(headSeq, expectedSeq) + 1,
        problem: 'The chain head does not match the last entry: entries were removed from the end, or the head was changed.',
      };
    }
    return { ok: true, entries: expectedSeq, headHash: prevHash };
  }
}

type AuditBody = Omit<AuditDoc, '_id' | 'prevHash' | 'hash'>;

export function hashEntry(prevHash: string, body: AuditBody): string {
  return createHash('sha256').update(prevHash).update('\n').update(canonicalJson(body)).digest('hex');
}

/** JSON with sorted keys, so the same entry always produces the same bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(toPlain(value)));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/**
 * Reduces a value to plain JSON: dates to ISO strings, ObjectIds to hex, undefined dropped.
 * Audit data is stored in this form, so what is hashed is exactly what is read back.
 */
export function toPlain(value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof ObjectId) return value.toHexString();
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (inner !== undefined) out[key] = toPlain(inner);
    }
    return out;
  }
  return value;
}
