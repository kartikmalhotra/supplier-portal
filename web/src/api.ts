/**
 * The one place that talks to the API: types of what it returns, and a small fetch wrapper.
 * The types mirror the view functions in api/src/services; they are not shared code on purpose,
 * so the front end only ever knows what the API chose to send.
 */

export type Role = 'buyer' | 'manager' | 'supplier';
export type SupplierState = 'candidate' | 'approved' | 'active' | 'blocked';
export type SupplierEvent = 'approve' | 'award' | 'block' | 'unblock';
export type RfqStatus = 'draft' | 'pending_approval' | 'approved' | 'sent' | 'closed' | 'award_pending' | 'awarded';
export type RfqEvent = 'submit' | 'approve' | 'reject' | 'revise' | 'send' | 'close' | 'recommend_award' | 'approve_award' | 'reject_award';
export type QuoteStatus = 'queued' | 'processing' | 'extracted' | 'failed';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  supplier: { id: string; name: string; state: SupplierState } | null;
}

export interface RfqLine {
  partId: string;
  partNumber: string;
  name: string;
  revision: string;
  quantity: number;
}

export interface RfqSummary {
  id: string;
  number: string;
  title: string;
  status: RfqStatus;
  currency: string;
  deadline: string;
  timezone: string;
  round: number;
  lines: RfqLine[];
  bidListCount: number;
  invited: number;
  quotesReceived: number;
  createdAt: string;
  sentAt: string | null;
  reminderSentAt: string | null;
  closedAt: string | null;
  closedBy: 'deadline' | 'buyer' | null;
}

export interface BidListRow {
  supplierId: string;
  name: string;
  country: string;
  state: SupplierState | null;
  eligible: boolean;
  invitedAt: string | null;
  latestVersion: number;
  outcome: { awarded: boolean; sharePct: number } | null;
}

export interface Approval {
  id: string;
  type: 'bid_list' | 'award';
  rfqId: string;
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn';
  snapshot: {
    rfqNumber?: string;
    suppliers?: { id: string; name: string; state: SupplierState }[];
    allocations?: { supplierId: string; name: string; sharePct: number; totalUnitPrice: number }[];
    rationale?: string;
    deadline?: string;
    currency?: string;
  };
  requestedAt: string;
  dueAt: string;
  overdue: boolean;
  escalatedAt: string | null;
  decidedAt: string | null;
  comment: string | null;
  rfq?: { number: string; title: string; status: RfqStatus } | null;
}

export interface RfqDetail extends RfqSummary {
  bidList: BidListRow[];
  approvals: Approval[];
  award: { status: string; rationale: string; allocations: { supplierName: string; sharePct: number; totalUnitPrice: number }[] } | null;
  allowedEvents: RfqEvent[];
  isPastDeadline: boolean;
}

export interface Supplier {
  id: string;
  name: string;
  country: string;
  state: SupplierState;
  blockedFrom: SupplierState | null;
  commodities: string[];
  sites: { name: string; country: string; code?: string }[];
  bidListEligible: boolean;
  allowedEvents: SupplierEvent[];
  updatedAt: string;
}

export interface Part {
  id: string;
  partNumber: string;
  name: string;
  revision: string;
  commodity: string;
  description: string;
  material: string;
  annualVolume: number;
  model: {
    version: string;
    lods: { preview: { bytes: number; triangles: number } | null; full: { bytes: number; triangles: number } };
    source: { title: string; author: string; licence: string; url: string; changes: string };
  };
}

export interface Reason {
  code: string;
  message: string;
  params?: Record<string, unknown> | null;
}

export const MONEY_FIELDS = ['material', 'process', 'overhead', 'tooling', 'logistics', 'margin', 'total'] as const;
export type MoneyField = (typeof MONEY_FIELDS)[number];

/** One figure as the buyer sees it: what was read, what the buyer decided, and what still needs a decision. */
export interface StaffField<T> {
  /** The value in force: the correction if there is one, otherwise what was read. */
  value: T | null;
  extracted: {
    value: T | null;
    raw: string | null;
    confidence: number;
    reasons: Reason[];
    source: { sheet: string; cell: string; header?: string | null } | null;
  };
  review: { action: 'corrected' | 'accepted'; value: T | null; byName: string; at: string; note: string | null } | null;
  /** Reasons that still apply after corrections. */
  reasons: Reason[];
  needsReview: boolean;
}

export interface WaitingInfo {
  attempts: number;
  reason: string;
  nextAttemptAt: string;
}

export interface StaffQuote {
  id: string;
  rfqId: string;
  supplierId: string;
  version: number;
  round: number;
  status: QuoteStatus;
  submittedAt: string;
  fileId: string;
  failure: { code: string; message: string } | null;
  waiting: WaitingInfo | null;
  extraction: { sheet: string | null; documentFlags: Reason[]; unmappedColumns: string[]; durationMs: number } | null;
  currency: StaffField<string> | null;
  lines: {
    partNumber: string;
    fields: Record<MoneyField, StaffField<number>>;
    consistency: { sum: number; total: number | null; delta: number | null; missing: string[]; ok: boolean };
  }[];
  openFlags: number;
  confirmed: { byName: string; at: string } | null;
}

export interface ComparisonColumn {
  supplierId: string;
  supplierName: string;
  versions: number;
  /** The version whose figures are compared. */
  current: StaffQuote | null;
  /** A newer upload that is still being read, or could not be read. */
  newer: StaffQuote | null;
}

export interface Comparison {
  rfq: { id: string; number: string; status: RfqStatus; currency: string; deadline: string; lines: { partNumber: string; name: string }[] };
  suppliers: ComparisonColumn[];
}

export type ReviewTarget = { kind: 'currency' } | { kind: 'money'; partNumber: string; field: MoneyField };

export interface SupplierField<T> {
  value: T | null;
  raw: string | null;
  confidence: number;
  reasons: Reason[];
  flagged: boolean;
}

export interface SupplierQuote {
  id: string;
  rfqId: string;
  version: number;
  round: number;
  status: QuoteStatus;
  submittedAt: string;
  file: { id: string; name: string; bytes: number } | null;
  failure: { code: string; message: string } | null;
  waiting: WaitingInfo | null;
  currency: SupplierField<string> | null;
  lines: { partNumber: string; fields: Record<MoneyField, SupplierField<number>> }[];
  flagged: number;
  documentFlags: Reason[];
}

export interface Invitation {
  id: string;
  number: string;
  title: string;
  currency: string;
  deadline: string;
  timezone: string;
  round: number;
  state: 'open' | 'closed';
  lines: RfqLine[];
  invitedAt: string;
  reminderSentAt: string | null;
  latestVersion: number;
  outcome: { awarded: boolean; sharePct: number } | null;
}

export type Vec3 = [number, number, number];

/** Where a pin sits: a named part of the model plus a position in that part's own frame. Never a face index. */
export interface PinAnchor {
  nodePath: string;
  localPosition: Vec3;
  localNormal: Vec3;
  /** Position in model space at rest. Used only if the part is missing from a later model version. */
  modelPosition: Vec3;
  modelVersion: string;
}

export interface CommentView {
  id: string;
  rfqId: string;
  partId: string;
  supplierId: string;
  author: { name: string; role: Role; isMe: boolean };
  body: string;
  anchor: PinAnchor | null;
  createdAt: string;
}

export interface ThreadRow {
  supplierId: string;
  supplierName: string;
  comments: number;
  lastCommentAt: string | null;
}

export interface AuditEntry {
  id: string;
  seq: number;
  at: string;
  actor: { kind: 'user' | 'system'; name: string; role?: Role };
  action: string;
  entity: { type: string; id: string };
  rfqId: string | null;
  supplierId: string | null;
  data: Record<string, unknown>;
  hash: string;
  prevHash: string;
}

export interface ChainReport {
  ok: boolean;
  entries: number;
  headHash: string;
  brokenAtSeq?: number;
  problem?: string;
}

export interface ClockInfo {
  now: string;
  offsetMs: number;
  simulationEnabled: boolean;
}

export interface DemoAccounts {
  demo: boolean;
  password?: string;
  accounts: User[];
}

/* ------------------------------------------------------------------ token */

const TOKEN_KEY = 'portal.token';
let memoryToken: string | null = null;

/**
 * The token lives in sessionStorage: it survives a reload, is gone when the tab closes, and two tabs
 * can hold two different users, which is what a reviewer testing buyer and manager side by side needs.
 */
export const tokenStore = {
  get(): string | null {
    try {
      return sessionStorage.getItem(TOKEN_KEY) ?? memoryToken;
    } catch {
      return memoryToken;
    }
  },
  set(token: string | null): void {
    memoryToken = token;
    try {
      if (token) sessionStorage.setItem(TOKEN_KEY, token);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      /* Storage is unavailable (private mode, embedded view): the token is kept in memory only. */
    }
  },
};

let onUnauthorized: () => void = () => undefined;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

/* ------------------------------------------------------------------ requests */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = tokenStore.get();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { ...init, headers });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK', 'The server could not be reached. Check your connection and try again.');
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string; details?: unknown } } | null;
    if (res.status === 401 && token) onUnauthorized();
    throw new ApiError(res.status, body?.error?.code ?? `HTTP_${res.status}`, body?.error?.message ?? `The request failed (${res.status}).`, body?.error?.details);
  }
  return res;
}

export async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  return (await request(path, signal ? { signal } : {})).json() as Promise<T>;
}

export async function send<T>(method: 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown): Promise<T> {
  const res = await request(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return res.json() as Promise<T>;
}

/** Downloads a binary with the sign-in token and reports progress, so a large model on a slow link shows how far it is. */
export async function getBinary(path: string, onProgress?: (loaded: number) => void, signal?: AbortSignal): Promise<ArrayBuffer> {
  return readWithProgress(await request(path, signal ? { signal } : {}), onProgress);
}

export async function readWithProgress(res: Response, onProgress?: (loaded: number) => void): Promise<ArrayBuffer> {
  if (!res.body || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(loaded);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export async function downloadFile(path: string, fallbackName: string): Promise<void> {
  const res = await request(path);
  const star = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get('content-disposition') ?? '');
  const name = star?.[1] ? decodeURIComponent(star[1]) : fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Multipart upload through XMLHttpRequest, because fetch cannot report upload progress. */
export function uploadFile<T>(path: string, file: File, onProgress: (fraction: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    const token = tokenStore.get();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'The upload did not reach the server. Check your connection and try again.'));
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* a non-JSON answer is handled below by status */
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as T);
        return;
      }
      const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
      if (xhr.status === 401) onUnauthorized();
      reject(new ApiError(xhr.status, error?.code ?? `HTTP_${xhr.status}`, error?.message ?? `The upload failed (${xhr.status}).`));
    };
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}

/* ------------------------------------------------------------------ query keys */

/** Every cached read has its key here, so the live-update handler can invalidate exactly what an event touches. */
export const keys = {
  me: ['me'] as const,
  clock: ['clock'] as const,
  demoAccounts: ['demo-accounts'] as const,
  rfqs: ['rfqs'] as const,
  rfq: (id: string) => ['rfq', id] as const,
  comparison: (rfqId: string) => ['comparison', rfqId] as const,
  suppliers: ['suppliers'] as const,
  parts: ['parts'] as const,
  part: (id: string) => ['part', id] as const,
  approvals: ['approvals'] as const,
  audit: ['audit'] as const,
  invitations: ['invitations'] as const,
  invitation: (rfqId: string) => ['invitation', rfqId] as const,
  ownQuotes: (rfqId: string) => ['own-quotes', rfqId] as const,
  threads: (rfqId: string) => ['threads', rfqId] as const,
  thread: (rfqId: string, supplierId: string) => ['thread', rfqId, supplierId] as const,
};
