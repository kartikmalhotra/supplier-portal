import { unlink } from 'node:fs/promises';
import { ObjectId, type ClientSession } from 'mongodb';
import { actorOf, scopeOf, type AuthContext, type Scope } from '../auth/context.js';
import type { AppContext } from '../context.js';
import {
  consistencyOf,
  effectiveValue,
  liveReasons,
  MONEY_FIELDS,
  needsReview,
  round4,
  type Consistency,
  type FieldRecord,
  type MoneyField,
  type Review,
} from '../domain/quoteMath.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import type { FileDoc, QuoteVersionDoc, RfqDoc } from '../types.js';
import { hex, staffAnd, staffOnly, supplierNames, tenantFilter } from './common.js';
import { UPLOAD_MIME } from './fileStore.js';
import { requireInvitation } from './supplierPortal.js';

/* ------------------------------------------------------------------ deadline rule */

/**
 * A quote is on time if the upload request arrived before the deadline while the RFQ was open.
 * `arrivedAt` is stamped before the file body is read, so a large workbook on a slow link is judged
 * by when the supplier sent it, not by when the last byte landed or when extraction finished.
 */
export function assertOpenAtArrival(rfq: RfqDoc, arrivedAt: Date): void {
  if (rfq.status !== 'sent') throw conflict('RFQ_CLOSED', 'This RFQ is not open for quotes.', { status: rfq.status });
  if (arrivedAt.getTime() >= rfq.deadline.getTime()) {
    throw conflict('RFQ_CLOSED', 'The response deadline has passed. Quotes can no longer be submitted.', { deadline: rfq.deadline });
  }
}

/** After the body has been read: still acceptable if the only thing that happened meanwhile is the deadline job. */
function assertStillAcceptable(rfq: RfqDoc, arrivedAt: Date): void {
  const closedByDeadlineInFlight = rfq.status === 'closed' && rfq.closedBy === 'deadline';
  if (rfq.status !== 'sent' && !closedByDeadlineInFlight) {
    throw conflict('RFQ_CLOSED', 'This RFQ is not open for quotes.', { status: rfq.status });
  }
  if (arrivedAt.getTime() >= rfq.deadline.getTime()) {
    throw conflict('RFQ_CLOSED', 'The response deadline has passed. Quotes can no longer be submitted.', { deadline: rfq.deadline });
  }
}

/** Runs before the upload body is parsed: an unknown or closed RFQ is refused without reading 30 MB. */
export async function precheckUpload(ctx: AppContext, auth: AuthContext, rfqId: ObjectId): Promise<Date> {
  const scope = scopeOf(auth);
  if (scope.kind !== 'supplier') throw forbidden();
  const arrivedAt = ctx.clock.now();
  const invitation = await ctx.c.invitations.findOne({ rfqId, supplierId: scope.supplierId });
  const rfq = invitation ? await ctx.c.rfqs.findOne({ _id: rfqId }) : null;
  if (!rfq) throw notFound('RFQ');
  assertOpenAtArrival(rfq, arrivedAt);
  return arrivedAt;
}

/* ------------------------------------------------------------------ submit */

export interface UploadedFile {
  tmpPath: string;
  originalName: string;
  arrivedAt: Date;
}

export async function submitQuote(ctx: AppContext, auth: AuthContext, rfqId: ObjectId, upload: UploadedFile) {
  const scope = scopeOf(auth);
  if (scope.kind !== 'supplier') {
    await unlink(upload.tmpPath).catch(() => undefined);
    throw forbidden();
  }
  const stored = await ctx.files.adopt(upload.tmpPath, hex(scope.supplierId), hex(rfqId), 'xlsx');

  const version = await ctx.audit.transaction(async (tx) => {
    const { session } = tx;
    const rfq = await ctx.c.rfqs.findOne({ _id: rfqId }, { session });
    if (!rfq) throw notFound('RFQ');
    assertStillAcceptable(rfq, upload.arrivedAt);

    // The version number comes from the invitation, incremented in this transaction: no gaps, no duplicates.
    const invitation = await ctx.c.invitations.findOneAndUpdate(
      { rfqId, supplierId: scope.supplierId },
      { $inc: { latestVersion: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!invitation) throw notFound('RFQ');

    const file: FileDoc = {
      _id: new ObjectId(),
      supplierId: scope.supplierId,
      rfqId,
      kind: 'cost_breakdown',
      originalName: cleanFileName(upload.originalName),
      mime: UPLOAD_MIME.xlsx,
      bytes: stored.bytes,
      sha256: stored.sha256,
      storageKey: stored.storageKey,
      uploadedBy: auth.userId,
      uploadedAt: upload.arrivedAt,
    };
    await ctx.c.files.insertOne(file, { session });

    const doc: QuoteVersionDoc = {
      _id: new ObjectId(),
      rfqId,
      supplierId: scope.supplierId,
      version: invitation.latestVersion,
      round: rfq.round,
      fileId: file._id,
      status: 'queued',
      job: { attempts: 0, serverErrors: 0, nextAttemptAt: new Date() },
      lines: [],
      submittedBy: auth.userId,
      submittedAt: upload.arrivedAt,
    };
    await ctx.c.quoteVersions.insertOne(doc, { session });

    tx.audit({
      actor: actorOf(auth),
      action: 'quote.submitted',
      entity: { type: 'quoteVersion', id: hex(doc._id) },
      rfqId: hex(rfqId),
      supplierId: hex(scope.supplierId),
      data: { rfqNumber: rfq.number, version: doc.version, round: doc.round, file: file.originalName, bytes: file.bytes, sha256: file.sha256 },
    });
    tx.afterCommit(() => {
      publishQuoteUpdate(ctx, doc);
      ctx.kickJobs();
    });
    return { doc, file };
  });
  return toSupplierQuoteView(version.doc, version.file);
}

function cleanFileName(name: string): string {
  // Display only. The stored object is addressed by a random key, never by this name.
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/]/g, '_').trim();
  return (cleaned || 'workbook.xlsx').slice(0, 200);
}

export function publishQuoteUpdate(ctx: AppContext, version: Pick<QuoteVersionDoc, '_id' | 'rfqId' | 'supplierId'>): void {
  ctx.events.publish({
    type: 'quote.updated',
    audience: staffAnd(version.supplierId),
    rfqId: hex(version.rfqId),
    supplierId: hex(version.supplierId),
    quoteVersionId: hex(version._id),
  });
}

/* ------------------------------------------------------------------ views */

function staffFieldView<T>(field: FieldRecord<T>, reasons = field.extracted.reasons) {
  return {
    value: effectiveValue(field),
    extracted: {
      value: field.extracted.value,
      raw: field.extracted.raw ?? null,
      confidence: field.extracted.confidence,
      reasons: field.extracted.reasons,
      source: field.extracted.source ?? null,
    },
    review: field.review
      ? {
          action: field.review.action,
          value: field.review.value ?? null,
          byName: field.review.byName,
          at: field.review.at,
          note: field.review.note ?? null,
        }
      : null,
    /** Reasons that still apply once buyer corrections are taken into account. */
    reasons,
    needsReview: needsReview(reasons, field),
  };
}

type StaffFieldView = ReturnType<typeof staffFieldView>;

export function toStaffQuoteView(version: QuoteVersionDoc) {
  const lines = version.lines.map((line) => {
    const consistency: Consistency = consistencyOf(line.fields);
    const fields = Object.fromEntries(
      MONEY_FIELDS.map((name) => [name, staffFieldView(line.fields[name], liveReasons(name, line.fields[name], consistency))]),
    ) as Record<MoneyField, StaffFieldView>;
    return { partNumber: line.partNumber, fields, consistency };
  });
  const currency = version.currency ? staffFieldView(version.currency) : null;
  const openFlags =
    lines.reduce((n, line) => n + MONEY_FIELDS.filter((name) => line.fields[name].needsReview).length, 0) +
    (currency?.needsReview ? 1 : 0);
  return {
    id: hex(version._id),
    rfqId: hex(version.rfqId),
    supplierId: hex(version.supplierId),
    version: version.version,
    round: version.round,
    status: version.status,
    submittedAt: version.submittedAt,
    fileId: hex(version.fileId),
    failure: version.failure ?? null,
    waiting: waitingOf(version),
    extraction: version.extraction ?? null,
    currency,
    lines,
    openFlags,
    confirmed: version.confirmed ? { byName: version.confirmed.byName, at: version.confirmed.at } : null,
  };
}

/**
 * What a supplier sees of its own quote: what was read from the file and what looked doubtful,
 * so it can fix the workbook and upload again. Buyer corrections and confirmation are internal.
 */
export function toSupplierQuoteView(version: QuoteVersionDoc, file?: FileDoc | null) {
  const field = <T>(f: FieldRecord<T>) => ({
    value: f.extracted.value,
    raw: f.extracted.raw ?? null,
    confidence: f.extracted.confidence,
    reasons: f.extracted.reasons,
    flagged: needsReview(f.extracted.reasons, { extracted: f.extracted }),
  });
  const lines = version.lines.map((line) => ({
    partNumber: line.partNumber,
    fields: Object.fromEntries(MONEY_FIELDS.map((name) => [name, field(line.fields[name])])),
  }));
  const currency = version.currency ? field(version.currency) : null;
  return {
    id: hex(version._id),
    rfqId: hex(version.rfqId),
    version: version.version,
    round: version.round,
    status: version.status,
    submittedAt: version.submittedAt,
    file: file ? { id: hex(file._id), name: file.originalName, bytes: file.bytes } : null,
    failure: version.failure ?? null,
    waiting: waitingOf(version),
    currency,
    lines,
    flagged:
      lines.reduce((n, line) => n + Object.values(line.fields).filter((f) => f.flagged).length, 0) + (currency?.flagged ? 1 : 0),
    documentFlags: version.extraction?.documentFlags ?? [],
  };
}

/** Set while a job is waiting for a retry, so both sides can say "processing is delayed" instead of spinning. */
function waitingOf(version: QuoteVersionDoc) {
  if (version.status !== 'queued' || !version.job.lastError) return null;
  return { attempts: version.job.attempts, reason: version.job.lastError.code, nextAttemptAt: version.job.nextAttemptAt };
}

/* ------------------------------------------------------------------ reads */

export async function listOwnVersions(ctx: AppContext, scope: Scope, rfqId: ObjectId) {
  if (scope.kind !== 'supplier') throw forbidden();
  // Without an invitation the answer is 404, not an empty list: an RFQ id must not be confirmable by probing.
  await requireInvitation(ctx, scope, rfqId);
  const filter = { $and: [{ rfqId }, tenantFilter(scope)] };
  const versions = await ctx.c.quoteVersions.find(filter).sort({ version: -1 }).toArray();
  const files = await ctx.c.files.find({ $and: [{ _id: { $in: versions.map((v) => v.fileId) } }, tenantFilter(scope)] }).toArray();
  const fileById = new Map(files.map((f) => [hex(f._id), f]));
  return versions.map((v) => toSupplierQuoteView(v, fileById.get(hex(v.fileId))));
}

export async function listVersionsForStaff(ctx: AppContext, rfqId: ObjectId, supplierId: ObjectId) {
  const versions = await ctx.c.quoteVersions.find({ rfqId, supplierId }).sort({ version: -1 }).toArray();
  return versions.map(toStaffQuoteView);
}

/** Side-by-side comparison: for each invited supplier, its newest readable version, plus anything newer still in flight. */
export async function getComparison(ctx: AppContext, rfqId: ObjectId) {
  const rfq = await ctx.c.rfqs.findOne({ _id: rfqId });
  if (!rfq) throw notFound('RFQ');
  const invitations = await ctx.c.invitations.find({ rfqId }).toArray();
  const names = await supplierNames(ctx, invitations.map((i) => i.supplierId));
  const versions = await ctx.c.quoteVersions.find({ rfqId }).sort({ supplierId: 1, version: -1 }).toArray();

  const suppliers = invitations
    .map((invitation) => {
      const own = versions.filter((v) => v.supplierId.equals(invitation.supplierId));
      const latest = own[0] ?? null;
      const current = own.find((v) => v.status === 'extracted') ?? null;
      return {
        supplierId: hex(invitation.supplierId),
        supplierName: names.get(hex(invitation.supplierId)) ?? '',
        versions: own.length,
        /** The version whose figures are compared. */
        current: current ? toStaffQuoteView(current) : null,
        /** A newer upload that is queued, processing or unreadable; null when `current` is the newest. */
        newer: latest && (!current || !latest._id.equals(current._id)) ? toStaffQuoteView(latest) : null,
      };
    })
    .sort((a, b) => a.supplierName.localeCompare(b.supplierName));

  return {
    rfq: { id: hex(rfq._id), number: rfq.number, status: rfq.status, currency: rfq.currency, deadline: rfq.deadline, lines: rfq.lines.map((l) => ({ partNumber: l.partNumber, name: l.name })) },
    suppliers,
  };
}

export async function getFileForDownload(ctx: AppContext, scope: Scope, fileId: ObjectId): Promise<FileDoc> {
  // The tenant filter is part of the lookup: another supplier's file id simply matches nothing.
  const file = await ctx.c.files.findOne({ $and: [{ _id: fileId }, tenantFilter(scope)] });
  if (!file) throw notFound('File');
  return file;
}

/* ------------------------------------------------------------------ buyer review */

export type ReviewTarget = { kind: 'currency' } | { kind: 'money'; partNumber: string; field: MoneyField };

export interface ReviewInput {
  target: ReviewTarget;
  action: 'correct' | 'accept' | 'clear';
  value?: number | string;
  note?: string;
}

async function loadReviewable(ctx: AppContext, versionId: ObjectId, session: ClientSession) {
  const version = await ctx.c.quoteVersions.findOne({ _id: versionId }, { session });
  if (!version) throw notFound('Quote version');
  if (version.status !== 'extracted') {
    throw conflict('QUOTE_NOT_EXTRACTED', `This version is "${version.status}"; there are no figures to review yet.`);
  }
  const newest = await ctx.c.quoteVersions.findOne(
    { rfqId: version.rfqId, supplierId: version.supplierId, status: 'extracted' },
    { session, sort: { version: -1 }, projection: { _id: 1, version: 1 } },
  );
  if (newest && !newest._id.equals(version._id)) {
    throw conflict('NOT_LATEST_VERSION', `Version ${newest.version} replaced this one. Review the newest version.`, { latestVersion: newest.version });
  }
  const rfq = await ctx.c.rfqs.findOne({ _id: version.rfqId }, { session });
  if (!rfq) throw notFound('RFQ');
  if (rfq.status === 'award_pending' || rfq.status === 'awarded') {
    throw conflict('RFQ_LOCKED', 'Figures are locked once an award has been recommended.');
  }
  return { version, rfq };
}

/**
 * The buyer corrects a figure, accepts it as read, or clears an earlier decision.
 * The extracted value is never changed: the correction is stored next to it with who and when.
 */
export async function reviewField(ctx: AppContext, auth: AuthContext, versionId: ObjectId, input: ReviewInput) {
  const updated = await ctx.audit.transaction(async (tx) => {
    const { version, rfq } = await loadReviewable(ctx, versionId, tx.session);
    if (version.confirmed) throw conflict('ALREADY_CONFIRMED', 'This quote is confirmed. Its figures can no longer be changed.');

    const { path, arrayFilters, field } = locate(version, input.target);
    let review: Review<number | string> | undefined;
    if (input.action === 'accept') {
      if (field.extracted.value === null) {
        throw unprocessable('CANNOT_ACCEPT_MISSING', 'There is no value to accept. Enter the figure, or ask the supplier for a new version.');
      }
      review = { action: 'accepted', by: hex(auth.userId), byName: auth.name, at: ctx.clock.now(), ...(input.note ? { note: input.note } : {}) };
    } else if (input.action === 'correct') {
      review = {
        action: 'corrected',
        value: normaliseValue(input),
        by: hex(auth.userId),
        byName: auth.name,
        at: ctx.clock.now(),
        ...(input.note ? { note: input.note } : {}),
      };
    }

    const result = await ctx.c.quoteVersions.findOneAndUpdate(
      { _id: versionId, status: 'extracted', confirmed: { $exists: false } },
      review ? { $set: { [path]: review } } : { $unset: { [path]: '' } },
      { session: tx.session, returnDocument: 'after', ...(arrayFilters ? { arrayFilters } : {}) },
    );
    if (!result) throw conflict('CONCURRENT_UPDATE', 'The quote changed while you were working. Reload and try again.');

    tx.audit({
      actor: actorOf(auth),
      action: review ? `quote.field_${review.action}` : 'quote.field_review_cleared',
      entity: { type: 'quoteVersion', id: hex(versionId) },
      rfqId: hex(version.rfqId),
      supplierId: hex(version.supplierId),
      data: {
        rfqNumber: rfq.number,
        version: version.version,
        target: input.target,
        extractedValue: field.extracted.value,
        reasons: field.extracted.reasons.map((r) => r.code),
        ...(review?.action === 'corrected' ? { correctedValue: review.value } : {}),
        ...(input.note ? { note: input.note } : {}),
      },
    });
    // Corrections are internal: only staff are told that something changed.
    tx.afterCommit(() =>
      ctx.events.publish({ type: 'quote.updated', audience: staffOnly, rfqId: hex(version.rfqId), quoteVersionId: hex(versionId) }),
    );
    return result;
  });
  return toStaffQuoteView(updated);
}

function locate(version: QuoteVersionDoc, target: ReviewTarget) {
  if (target.kind === 'currency') {
    if (!version.currency) throw notFound('Field');
    return { path: 'currency.review', arrayFilters: undefined, field: version.currency as FieldRecord<number | string> };
  }
  const line = version.lines.find((l) => l.partNumber === target.partNumber);
  if (!line) throw notFound('Quote line');
  return {
    path: `lines.$[line].fields.${target.field}.review`,
    arrayFilters: [{ 'line.partNumber': target.partNumber }],
    field: line.fields[target.field] as FieldRecord<number | string>,
  };
}

function normaliseValue(input: ReviewInput): number | string {
  if (input.target.kind === 'currency') {
    if (typeof input.value !== 'string' || !/^[A-Za-z]{3}$/.test(input.value)) {
      throw unprocessable('INVALID_VALUE', 'Enter a three-letter currency code, for example EUR.');
    }
    return input.value.toUpperCase();
  }
  if (typeof input.value !== 'number' || !Number.isFinite(input.value) || input.value < 0) {
    throw unprocessable('INVALID_VALUE', 'Enter an amount of zero or more.');
  }
  return round4(input.value);
}

/** The buyer confirms every figure of one quote. Refused while any figure is still in doubt. */
export async function confirmQuote(ctx: AppContext, auth: AuthContext, versionId: ObjectId) {
  const updated = await ctx.audit.transaction(async (tx) => {
    const { version, rfq } = await loadReviewable(ctx, versionId, tx.session);
    if (version.confirmed) throw conflict('ALREADY_CONFIRMED', 'This quote is already confirmed.');
    const view = toStaffQuoteView(version);
    if (view.openFlags > 0) {
      const open = [
        ...(view.currency?.needsReview ? ['currency'] : []),
        ...view.lines.flatMap((line) => MONEY_FIELDS.filter((name) => line.fields[name].needsReview).map((name) => `${line.partNumber}.${name}`)),
      ];
      throw conflict('OPEN_FLAGS', `${view.openFlags} figure(s) still need a decision before this quote can be confirmed.`, { open });
    }
    const confirmed = { by: auth.userId, byName: auth.name, at: ctx.clock.now() };
    const result = await ctx.c.quoteVersions.findOneAndUpdate(
      { _id: versionId, status: 'extracted', confirmed: { $exists: false } },
      { $set: { confirmed } },
      { session: tx.session, returnDocument: 'after' },
    );
    if (!result) throw conflict('CONCURRENT_UPDATE', 'The quote changed while you were working. Reload and try again.');
    tx.audit({
      actor: actorOf(auth),
      action: 'quote.confirmed',
      entity: { type: 'quoteVersion', id: hex(versionId) },
      rfqId: hex(version.rfqId),
      supplierId: hex(version.supplierId),
      data: {
        rfqNumber: rfq.number,
        version: version.version,
        // The figures as confirmed, so the trail shows exactly what the buyer signed off.
        currency: view.currency?.value ?? null,
        lines: view.lines.map((line) => ({
          partNumber: line.partNumber,
          ...Object.fromEntries(MONEY_FIELDS.map((name) => [name, line.fields[name].value])),
        })),
      },
    });
    tx.afterCommit(() =>
      ctx.events.publish({ type: 'quote.updated', audience: staffOnly, rfqId: hex(version.rfqId), quoteVersionId: hex(versionId) }),
    );
    return result;
  });
  return toStaffQuoteView(updated);
}
