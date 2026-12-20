import type { AppContext } from '../context.js';
import { MONEY_FIELDS, type MoneyField, type FieldRecord } from '../domain/quoteMath.js';
import type { QuoteLine, QuoteVersionDoc } from '../types.js';
import { SYSTEM_ACTOR } from './audit.js';
import { hex } from './common.js';
import { PermanentExtractionError, TransientExtractionError, type ExtractionResult } from './documentService.js';
import { publishQuoteUpdate } from './quotes.js';

/**
 * The extraction queue. It lives in MongoDB, in the quote version itself:
 *
 *   queued --claim--> processing --ok--> extracted
 *     ^                   |  \--bad file--> failed          (permanent: the supplier uploads again)
 *     +---- retry later --+                                   (service down or faulty: keep the job)
 *
 * A claim is one atomic findOneAndUpdate, so several runners never take the same job. Nothing is
 * held in memory: if this process dies mid-job the lock goes stale and the job is queued again.
 *
 * Retry timing uses wall time. The business clock is for deadlines, and a quote's place relative to
 * the deadline was fixed when the upload arrived; how long extraction takes never changes it.
 */
const BACKOFF_MS = [5_000, 10_000, 20_000, 30_000];
/** A reachable service that keeps failing on one file marks that file as failed after this many tries. */
const MAX_SERVER_ERRORS = 5;

export class ExtractionRunner {
  private pumping: Promise<void> | null = null;
  private again = false;

  constructor(private readonly ctx: AppContext) {}

  /** Runs jobs until none is due. Safe to call at any time; overlapping calls share one run. */
  pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return this.pumping;
    }
    this.pumping = (async () => {
      do {
        this.again = false;
        await this.requeueStale();
        const workers = Array.from({ length: this.ctx.config.EXTRACTION_CONCURRENCY }, () => this.work());
        await Promise.all(workers);
      } while (this.again);
    })().finally(() => {
      this.pumping = null;
    });
    return this.pumping;
  }

  private async work(): Promise<void> {
    for (;;) {
      const job = await this.claim();
      if (!job) return;
      try {
        await this.process(job);
      } catch (err) {
        this.ctx.log.error({ err, quoteVersionId: hex(job._id) }, 'extraction job crashed');
        // Counted like a service fault, so a job that always crashes the runner is given up on, not retried for ever.
        await this.retryLater(job, 'RUNNER_ERROR', (err as Error).message, true);
      }
    }
  }

  private claim(): Promise<QuoteVersionDoc | null> {
    const now = new Date();
    return this.ctx.c.quoteVersions.findOneAndUpdate(
      { status: 'queued', 'job.nextAttemptAt': { $lte: now } },
      { $set: { status: 'processing', 'job.lockedAt': now }, $inc: { 'job.attempts': 1 } },
      { sort: { submittedAt: 1 }, returnDocument: 'after' },
    );
  }

  /** A job locked for longer than any call could take belongs to a runner that died. */
  private async requeueStale(): Promise<void> {
    const staleBefore = new Date(Date.now() - this.ctx.config.DOCSVC_TIMEOUT_MS * 2);
    await this.ctx.c.quoteVersions.updateMany(
      { status: 'processing', 'job.lockedAt': { $lt: staleBefore } },
      { $set: { status: 'queued', 'job.nextAttemptAt': new Date() }, $unset: { 'job.lockedAt': '' } },
    );
  }

  private async process(job: QuoteVersionDoc): Promise<void> {
    const { ctx } = this;
    publishQuoteUpdate(ctx, job);
    const [file, rfq] = await Promise.all([ctx.c.files.findOne({ _id: job.fileId }), ctx.c.rfqs.findOne({ _id: job.rfqId })]);
    if (!file || !rfq) {
      await this.fail(job, 'RECORD_MISSING', 'The uploaded file record is missing.');
      return;
    }
    const started = Date.now();
    let result: ExtractionResult;
    try {
      result = await ctx.docsvc.extract({
        jobId: hex(job._id),
        fileName: file.originalName,
        file: () => ctx.files.blob(file.storageKey, file.mime),
        context: { rfqNumber: rfq.number, rfqCurrency: rfq.currency, expectedParts: rfq.lines.map((l) => l.partNumber) },
      });
    } catch (err) {
      if (err instanceof PermanentExtractionError) return this.fail(job, err.code, err.message);
      if (err instanceof TransientExtractionError) {
        const serviceAnswered = !['DOCSVC_UNREACHABLE', 'DOCSVC_TIMEOUT'].includes(err.code);
        return this.retryLater(job, err.code, err.message, serviceAnswered);
      }
      throw err;
    }
    await this.complete(job, result, Date.now() - started);
  }

  private async complete(job: QuoteVersionDoc, result: ExtractionResult, durationMs: number): Promise<void> {
    const { ctx } = this;
    const lines: QuoteLine[] = result.lines.map((line) => ({
      partNumber: line.partNumber,
      fields: Object.fromEntries(MONEY_FIELDS.map((name) => [name, { extracted: line.fields[name] }])) as Record<
        MoneyField,
        FieldRecord<number>
      >,
    }));
    await ctx.audit.transaction(async (tx) => {
      const updated = await ctx.c.quoteVersions.updateOne(
        { _id: job._id, status: 'processing' },
        {
          $set: {
            status: 'extracted',
            currency: { extracted: result.currency },
            lines,
            extraction: {
              engine: result.engine,
              completedAt: ctx.clock.now(),
              durationMs,
              sheet: result.sheet,
              documentFlags: result.documentFlags,
              unmappedColumns: result.unmappedColumns,
            },
          },
          $unset: { 'job.lockedAt': '', 'job.lastError': '' },
        },
        { session: tx.session },
      );
      if (updated.modifiedCount !== 1) return;
      tx.audit({
        actor: SYSTEM_ACTOR,
        action: 'quote.extracted',
        entity: { type: 'quoteVersion', id: hex(job._id) },
        rfqId: hex(job.rfqId),
        supplierId: hex(job.supplierId),
        data: { version: job.version, engine: result.engine, fields: result.summary.fields, flagged: result.summary.flagged, attempts: job.job.attempts },
      });
      tx.afterCommit(() => publishQuoteUpdate(ctx, job));
    });
  }

  private async fail(job: QuoteVersionDoc, code: string, message: string): Promise<void> {
    const { ctx } = this;
    await ctx.audit.transaction(async (tx) => {
      const updated = await ctx.c.quoteVersions.updateOne(
        { _id: job._id, status: 'processing' },
        { $set: { status: 'failed', failure: { code, message } }, $unset: { 'job.lockedAt': '' } },
        { session: tx.session },
      );
      if (updated.modifiedCount !== 1) return;
      tx.audit({
        actor: SYSTEM_ACTOR,
        action: 'quote.extraction_failed',
        entity: { type: 'quoteVersion', id: hex(job._id) },
        rfqId: hex(job.rfqId),
        supplierId: hex(job.supplierId),
        data: { version: job.version, code, message },
      });
      tx.afterCommit(() => publishQuoteUpdate(ctx, job));
    });
  }

  private async retryLater(job: QuoteVersionDoc, code: string, message: string, serviceAnswered: boolean): Promise<void> {
    const serverErrors = job.job.serverErrors + (serviceAnswered ? 1 : 0);
    if (serverErrors >= MAX_SERVER_ERRORS) {
      return this.fail(job, 'EXTRACTION_GAVE_UP', 'This file could not be processed after several attempts. Your buyer has been told.');
    }
    const delay = BACKOFF_MS[Math.min(job.job.attempts - 1, BACKOFF_MS.length - 1)] ?? 30_000;
    await this.ctx.c.quoteVersions.updateOne(
      { _id: job._id, status: 'processing' },
      {
        $set: {
          status: 'queued',
          'job.nextAttemptAt': new Date(Date.now() + delay),
          'job.lastError': { code, message, at: new Date() },
          'job.serverErrors': serverErrors,
        },
        $unset: { 'job.lockedAt': '' },
      },
    );
    this.ctx.log.warn({ quoteVersionId: hex(job._id), code, attempts: job.job.attempts, retryInMs: delay }, 'extraction deferred');
    publishQuoteUpdate(this.ctx, job);
  }
}
