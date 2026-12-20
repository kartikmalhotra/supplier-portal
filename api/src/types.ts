import type { ObjectId } from 'mongodb';
import type { FieldRecord, MoneyField, Reason } from './domain/quoteMath.js';
import type { RfqStatus } from './domain/rfqStateMachine.js';
import type { SupplierState } from './domain/supplierStateMachine.js';

export type Role = 'buyer' | 'manager' | 'supplier';
export const STAFF_ROLES: readonly Role[] = ['buyer', 'manager'];
export type Locale = 'en' | 'ja';

/* ---------- identity ---------- */

export interface UserDoc {
  _id: ObjectId;
  email: string;
  name: string;
  role: Role;
  /** Set for supplier users only. It is the tenant key for everything they can reach. */
  supplierId?: ObjectId;
  passwordHash: string;
  locale: Locale;
  active: boolean;
  createdAt: Date;
}

/* ---------- master data ---------- */

export interface SupplierSite {
  name: string;
  country: string;
  /** Issued once, when the supplier is approved. */
  code?: string;
}

export interface SupplierDoc {
  _id: ObjectId;
  name: string;
  country: string;
  state: SupplierState;
  /** State held when the supplier was blocked; unblock returns to it. */
  blockedFrom?: SupplierState;
  commodities: string[];
  sites: SupplierSite[];
  /** Optimistic concurrency: every state change checks and increments it. */
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ModelLod {
  /** File name under ASSETS_DIR/models. */
  file: string;
  bytes: number;
  triangles: number;
}

export interface PartDoc {
  _id: ObjectId;
  partNumber: string;
  name: string;
  revision: string;
  commodity: string;
  description: string;
  material: string;
  annualVolume: number;
  model: {
    /** Content hash of the full model. Pins record it, so a re-export can be detected. */
    version: string;
    lods: { preview?: ModelLod; full: ModelLod };
    source: { title: string; author: string; licence: string; url: string; changes: string };
  };
}

/* ---------- RFQ ---------- */

export interface RfqLine {
  partId: ObjectId;
  /** Snapshot of the PLM requirement at creation, so later PLM changes cannot alter a sent RFQ. */
  partNumber: string;
  name: string;
  revision: string;
  quantity: number;
}

export interface BidListEntry {
  supplierId: ObjectId;
  addedBy: ObjectId;
  addedAt: Date;
}

export interface RfqDoc {
  _id: ObjectId;
  number: string;
  title: string;
  status: RfqStatus;
  lines: RfqLine[];
  currency: string;
  /** One instant for every supplier. */
  deadline: Date;
  /** Zone the deadline was set in; shown next to the viewer's local time. */
  timezone: string;
  bidList: BidListEntry[];
  round: number;
  createdBy: ObjectId;
  createdAt: Date;
  updatedAt: Date;
  sentAt?: Date;
  reminderSentAt?: Date;
  closedAt?: Date;
  closedBy?: 'deadline' | 'buyer';
  version: number;
}

export type ApprovalType = 'bid_list' | 'award';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

export interface ApprovalDoc {
  _id: ObjectId;
  type: ApprovalType;
  rfqId: ObjectId;
  awardId?: ObjectId;
  status: ApprovalStatus;
  /** What was put in front of the approver, frozen at request time. */
  snapshot: Record<string, unknown>;
  requestedBy: ObjectId;
  requestedAt: Date;
  /** Working-day time limit. Past it the scheduler escalates once. */
  dueAt: Date;
  escalatedAt?: Date;
  decidedBy?: ObjectId;
  decidedAt?: Date;
  comment?: string;
}

export interface InvitationDoc {
  _id: ObjectId;
  rfqId: ObjectId;
  supplierId: ObjectId;
  invitedAt: Date;
  reminderSentAt?: Date;
  /** Highest quote version received; 0 until the first upload. */
  latestVersion: number;
  outcome?: { awarded: boolean; sharePct: number };
}

/* ---------- quotes ---------- */

export type QuoteStatus = 'queued' | 'processing' | 'extracted' | 'failed';

export interface QuoteLine {
  partNumber: string;
  fields: Record<MoneyField, FieldRecord<number>>;
}

/**
 * One uploaded workbook. Versions are immutable facts: a revision inserts version n + 1.
 * The document also carries its own extraction job state, so a claim is one atomic update.
 */
export interface QuoteVersionDoc {
  _id: ObjectId;
  rfqId: ObjectId;
  supplierId: ObjectId;
  version: number;
  round: number;
  fileId: ObjectId;
  status: QuoteStatus;
  job: {
    attempts: number;
    /** Attempts on which the document service answered with a fault (as opposed to being unreachable). */
    serverErrors: number;
    /** Wall time, not business time: retries are an operational matter. */
    nextAttemptAt: Date;
    lockedAt?: Date;
    lastError?: { code: string; message: string; at: Date };
  };
  extraction?: {
    engine: { name: string; version: string };
    completedAt: Date;
    durationMs: number;
    sheet: string | null;
    documentFlags: Reason[];
    unmappedColumns: string[];
  };
  currency?: FieldRecord<string>;
  lines: QuoteLine[];
  /** Set when the file can never be read (corrupt, wrong type). The supplier must upload again. */
  failure?: { code: string; message: string };
  confirmed?: { by: ObjectId; byName: string; at: Date };
  submittedBy: ObjectId;
  submittedAt: Date;
}

export interface FileDoc {
  _id: ObjectId;
  supplierId: ObjectId;
  rfqId: ObjectId;
  kind: 'cost_breakdown';
  originalName: string;
  mime: string;
  bytes: number;
  sha256: string;
  /** Path inside the file store. Never sent to a client. */
  storageKey: string;
  uploadedBy: ObjectId;
  uploadedAt: Date;
}

/* ---------- 3D comments ---------- */

/**
 * Where a pin sits. The position is in the local space of a named mesh, so the pin follows that
 * mesh through exploded view and any level-of-detail swap. Face indices are never stored: they
 * change whenever the model is simplified.
 */
export interface PinAnchor {
  /** Slash-joined node names from the scene root to the mesh. */
  nodePath: string;
  localPosition: [number, number, number];
  localNormal: [number, number, number];
  /** Position in model space at rest. Fallback when the node is missing from a later model version. */
  modelPosition: [number, number, number];
  modelVersion: string;
}

export interface CommentDoc {
  _id: ObjectId;
  rfqId: ObjectId;
  partId: ObjectId;
  /** The thread owner. A buyer's comment in a supplier's thread carries that supplier's id. */
  supplierId: ObjectId;
  authorId: ObjectId;
  authorName: string;
  authorRole: Role;
  body: string;
  anchor?: PinAnchor;
  createdAt: Date;
}

/* ---------- award ---------- */

export interface AwardDoc {
  _id: ObjectId;
  rfqId: ObjectId;
  status: 'pending_approval' | 'approved' | 'rejected';
  allocations: { supplierId: ObjectId; sharePct: number; quoteVersionId: ObjectId; totalUnitPrice: number }[];
  rationale: string;
  recommendedBy: ObjectId;
  recommendedAt: Date;
  approvalId: ObjectId;
  decidedBy?: ObjectId;
  decidedAt?: Date;
}

/* ---------- audit, notifications, settings ---------- */

export interface AuditActor {
  kind: 'user' | 'system';
  userId?: string;
  name: string;
  role?: Role;
  supplierId?: string;
}

export interface AuditDoc {
  _id: ObjectId;
  /** Gapless sequence. Together with prevHash it makes removal or reordering detectable. */
  seq: number;
  /** Business time (equals wall time unless the simulated clock is on). */
  at: Date;
  actor: AuditActor;
  action: string;
  entity: { type: string; id: string };
  rfqId?: string;
  supplierId?: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditHeadDoc {
  _id: 'head';
  seq: number;
  hash: string;
}

export interface NotificationDoc {
  _id: ObjectId;
  /** Exactly one audience: one supplier's users, or the staff holding a role. */
  supplierId?: ObjectId;
  role?: Role;
  type: 'rfq_invitation' | 'rfq_reminder' | 'rfq_closed' | 'approval_requested' | 'approval_escalated' | 'award_result';
  rfqId?: ObjectId;
  params: Record<string, unknown>;
  createdAt: Date;
}

export interface SettingDoc {
  _id: string;
  value: unknown;
}

export interface CounterDoc {
  _id: string;
  seq: number;
}
