import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermanentExtractionError, TransientExtractionError } from '../../src/services/documentService.js';
import { createWorld, extraction, id, PART_NUMBER, sendRfqTo, uploadAndExtract, type World } from '../helpers.js';

type FieldView = { value: number | null; needsReview: boolean; reasons: { code: string }[]; extracted: { value: number | null }; review: { action: string; value: number | null; byName: string } | null };
type QuoteView = { id: string; version: number; status: string; openFlags: number; confirmed: unknown; lines: { fields: Record<string, FieldView>; consistency: { ok: boolean; sum: number } }[]; currency: { value: string; needsReview: boolean } };

/** From upload to buyer confirmation: the path the brief says must stay whole. */
describe('extraction, flags, buyer correction and confirmation', () => {
  let world: World;
  let rfqId: string;

  const comparison = async () => (await world.as('buyer').get(`/api/rfqs/${rfqId}/comparison`).expect(200)).body as { suppliers: { supplierName: string; current: QuoteView | null; newer: { status: string; failure?: { code: string }; waiting?: { reason: string } } | null }[] };
  const quoteOf = async (name: string) => {
    const found = (await comparison()).suppliers.find((s) => s.supplierName === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const review = (versionId: string, body: object) => world.as('buyer').patch(`/api/quote-versions/${versionId}/review`, body);
  const money = (field: string) => ({ kind: 'money', partNumber: PART_NUMBER, field });

  beforeAll(async () => {
    world = await createWorld();
    rfqId = await sendRfqTo(world, ['alpha', 'bravo']);
  });
  afterAll(() => world.close());

  it('shows the supplier the status of its upload: queued, then extracted', async () => {
    const uploaded = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(202);
    expect(uploaded.body).toMatchObject({ version: 1, status: 'queued', lines: [], file: { name: 'quote.xlsx' } });

    // Two missing fields and, as a consequence, a total that cannot be verified.
    world.docsvc.queue.push(extraction({ overhead: null, logistics: null, total: 25 }));
    await world.scheduler.extraction.pump();

    const own = (await world.as('alpha').get(`/api/supplier/invitations/${rfqId}/quotes`).expect(200)).body[0];
    expect(own).toMatchObject({ status: 'extracted', flagged: 2 });
    expect(own.lines[0].fields.overhead).toMatchObject({ value: null, flagged: true, reasons: [{ code: 'MISSING_VALUE' }] });
    // The document service received the RFQ facts it validates against.
    expect(world.docsvc.calls[0]?.context).toEqual({ rfqNumber: expect.stringMatching(/^RFQ-/), rfqCurrency: 'EUR', expectedParts: [PART_NUMBER] });
  });

  it('hands the flagged fields to the buyer and blocks confirmation until each one is decided', async () => {
    const { current } = await quoteOf('Alpha Castings');
    expect(current).toMatchObject({ version: 1, status: 'extracted', openFlags: 3, confirmed: null });
    const fields = current!.lines[0]!.fields;
    expect(fields.overhead).toMatchObject({ value: null, needsReview: true });
    expect(fields.logistics).toMatchObject({ value: null, needsReview: true });
    expect(fields.total!.reasons.map((r) => r.code)).toEqual(['TOTAL_MISMATCH']);
    expect(fields.material).toMatchObject({ value: 10, needsReview: false });

    const res = await world.as('buyer').post(`/api/quote-versions/${current!.id}/confirm`).expect(409);
    expect(res.body.error).toMatchObject({ code: 'OPEN_FLAGS', details: { open: [`${PART_NUMBER}.overhead`, `${PART_NUMBER}.logistics`, `${PART_NUMBER}.total`] } });
  });

  it('stores a correction next to the extracted value, which stays as read', async () => {
    const { current } = await quoteOf('Alpha Castings');
    const versionId = current!.id;
    await review(versionId, { target: money('overhead'), action: 'accept' }).expect(422); // nothing to accept
    await review(versionId, { target: money('overhead'), action: 'correct', value: -1 }).expect(422);
    await review(versionId, { target: money('overhead'), action: 'correct', value: 'three' }).expect(422);
    await world.as('manager').patch(`/api/quote-versions/${versionId}/review`, { target: money('overhead'), action: 'correct', value: 3 }).expect(403);

    const after = (await review(versionId, { target: money('overhead'), action: 'correct', value: 3, note: 'From the supplier email of 12 Dec' }).expect(200)).body as QuoteView;
    expect(after.lines[0]!.fields.overhead).toMatchObject({
      value: 3,
      needsReview: false,
      extracted: { value: null },
      review: { action: 'corrected', value: 3, byName: world.users.buyer.name, note: 'From the supplier email of 12 Dec' },
    });
    expect(after.openFlags).toBe(2);

    const stored = await world.ctx.c.quoteVersions.findOne({ supplierId: world.suppliers.alpha._id });
    expect(stored?.lines[0]?.fields.overhead.extracted).toMatchObject({ value: null, reasons: [{ code: 'MISSING_VALUE' }] });
    expect(stored?.lines[0]?.fields.overhead.review).toMatchObject({ action: 'corrected', value: 3, by: id(world.users.buyer) });
  });

  it('clears the total mismatch by itself once the missing components are filled in', async () => {
    const { current } = await quoteOf('Alpha Castings');
    const after = (await review(current!.id, { target: money('logistics'), action: 'correct', value: 1 }).expect(200)).body as QuoteView;
    expect(after.lines[0]!.consistency).toMatchObject({ ok: true, sum: 25 });
    expect(after.lines[0]!.fields.total).toMatchObject({ needsReview: false, reasons: [] });
    expect(after.openFlags).toBe(0);
  });

  it('raises a new mismatch when a correction breaks the sum, and lets the buyer undo it', async () => {
    const { current } = await quoteOf('Alpha Castings');
    const broken = (await review(current!.id, { target: money('material'), action: 'correct', value: 12 }).expect(200)).body as QuoteView;
    expect(broken.lines[0]!.fields.total).toMatchObject({ needsReview: true, reasons: [{ code: 'TOTAL_MISMATCH' }] });
    const undone = (await review(current!.id, { target: money('material'), action: 'clear' }).expect(200)).body as QuoteView;
    expect(undone.lines[0]!.fields.material).toMatchObject({ value: 10, review: null });
    expect(undone.openFlags).toBe(0);
  });

  it('confirms the quote, records the confirmed figures, and then locks them', async () => {
    const { current } = await quoteOf('Alpha Castings');
    const confirmed = (await world.as('buyer').post(`/api/quote-versions/${current!.id}/confirm`).expect(200)).body as QuoteView;
    expect(confirmed.confirmed).toMatchObject({ byName: world.users.buyer.name });

    await review(current!.id, { target: money('material'), action: 'correct', value: 1 }).expect(409);
    await world.as('buyer').post(`/api/quote-versions/${current!.id}/confirm`).expect(409);

    const audit = await world.as('manager').get(`/api/audit?entityId=${current!.id}&limit=50`).expect(200);
    const actions = audit.body.entries.map((e: { action: string }) => e.action).reverse();
    expect(actions).toEqual([
      'quote.submitted',
      'quote.extracted',
      'quote.field_corrected',
      'quote.field_corrected',
      'quote.field_corrected',
      'quote.field_review_cleared',
      'quote.confirmed',
    ]);
    expect(audit.body.entries[0].data).toMatchObject({
      currency: 'EUR',
      lines: [{ partNumber: PART_NUMBER, material: 10, process: 5, overhead: 3, tooling: 2, logistics: 1, margin: 4, total: 25 }],
    });
    const overheadEntry = audit.body.entries.find((e: { action: string; data: { target: { field: string } } }) => e.action === 'quote.field_corrected' && e.data.target.field === 'overhead');
    expect(overheadEntry.data).toMatchObject({ extractedValue: null, correctedValue: 3, reasons: ['MISSING_VALUE'], note: 'From the supplier email of 12 Dec' });
  });

  it('keeps buyer corrections and the confirmation out of the supplier\'s view', async () => {
    const own = (await world.as('alpha').get(`/api/supplier/invitations/${rfqId}/quotes`).expect(200)).body[0];
    expect(own.lines[0].fields.overhead).toEqual({ value: null, raw: null, confidence: 0.2, reasons: [{ code: 'MISSING_VALUE', message: 'overhead is empty.' }], flagged: true });
    expect(JSON.stringify(own)).not.toMatch(/review|confirmed|corrected|supplier email/);
  });

  it('flags a currency that differs from the RFQ and accepts a buyer decision on it', async () => {
    await uploadAndExtract(world, 'bravo', rfqId, extraction({}, { currency: 'USD', currencyReasons: [{ code: 'CURRENCY_MISMATCH', message: 'Quoted in USD; the RFQ is in EUR.' }] }));
    const { current } = await quoteOf('Bravo Machining');
    expect(current).toMatchObject({ openFlags: 1, currency: { value: 'USD', needsReview: true } });
    await review(current!.id, { target: { kind: 'currency' }, action: 'correct', value: 'euro' }).expect(422);
    const after = (await review(current!.id, { target: { kind: 'currency' }, action: 'correct', value: 'eur' }).expect(200)).body as QuoteView;
    expect(after).toMatchObject({ openFlags: 0, currency: { value: 'EUR', needsReview: false } });
  });

  it('moves the buyer to the newest version when the supplier revises', async () => {
    const before = await quoteOf('Bravo Machining');
    await uploadAndExtract(world, 'bravo', rfqId, extraction({ material: 9, total: 24 }));
    const after = await quoteOf('Bravo Machining');
    expect(after.current).toMatchObject({ version: 2, openFlags: 0, confirmed: null });
    const stale = await review(before.current!.id, { target: money('material'), action: 'accept' }).expect(409);
    expect(stale.body.error).toMatchObject({ code: 'NOT_LATEST_VERSION', details: { latestVersion: 2 } });
  });

  describe('when the document service misbehaves', () => {
    it('keeps the upload and retries while the service is unreachable', async () => {
      world.docsvc.queue.push(new TransientExtractionError('DOCSVC_UNREACHABLE', 'The document service cannot be reached.'));
      const uploaded = await uploadAndExtract(world, 'bravo', rfqId);
      expect(uploaded.version).toBe(3);

      const own = (await world.as('bravo').get(`/api/supplier/invitations/${rfqId}/quotes`).expect(200)).body[0];
      expect(own).toMatchObject({ version: 3, status: 'queued', waiting: { reason: 'DOCSVC_UNREACHABLE', attempts: 1 } });
      // The buyer still compares version 2 and is told a newer one is waiting.
      const row = await quoteOf('Bravo Machining');
      expect(row.current).toMatchObject({ version: 2 });
      expect(row.newer).toMatchObject({ status: 'queued', waiting: { reason: 'DOCSVC_UNREACHABLE' } });

      // Not due yet: the backoff has not elapsed.
      await world.scheduler.extraction.pump();
      expect((await world.ctx.c.quoteVersions.findOne({ _id: { $exists: true }, version: 3, supplierId: world.suppliers.bravo._id }))?.status).toBe('queued');

      // The service is back and the retry time has come.
      await world.ctx.c.quoteVersions.updateOne({ version: 3, supplierId: world.suppliers.bravo._id }, { $set: { 'job.nextAttemptAt': new Date(0) } });
      await world.scheduler.extraction.pump();
      expect((await quoteOf('Bravo Machining')).current).toMatchObject({ version: 3, status: 'extracted' });
      const job = await world.ctx.c.quoteVersions.findOne({ version: 3, supplierId: world.suppliers.bravo._id });
      expect(job?.job).toMatchObject({ attempts: 2, serverErrors: 0 });
    });

    it('marks a file that can never be read as failed, with the reason, and leaves the last good version in the comparison', async () => {
      await uploadAndExtract(world, 'bravo', rfqId, new PermanentExtractionError('NO_COST_TABLE', 'No cost breakdown table was found in this workbook.'));
      const own = (await world.as('bravo').get(`/api/supplier/invitations/${rfqId}/quotes`).expect(200)).body[0];
      expect(own).toMatchObject({ version: 4, status: 'failed', failure: { code: 'NO_COST_TABLE', message: 'No cost breakdown table was found in this workbook.' } });
      const row = await quoteOf('Bravo Machining');
      expect(row.current).toMatchObject({ version: 3 });
      expect(row.newer).toMatchObject({ status: 'failed', failure: { code: 'NO_COST_TABLE' } });
      const audit = await world.as('manager').get('/api/audit?action=quote.extraction_failed').expect(200);
      expect(audit.body.entries[0].data).toMatchObject({ version: 4, code: 'NO_COST_TABLE' });
    });

    it('gives up on a file that makes the service fail five times, instead of retrying for ever', async () => {
      for (let i = 0; i < 5; i += 1) world.docsvc.queue.push(new TransientExtractionError('DOCSVC_HTTP_500', 'The document service answered 500.'));
      await world.as('bravo').upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(202);
      for (let i = 0; i < 5; i += 1) {
        await world.ctx.c.quoteVersions.updateOne({ version: 5, supplierId: world.suppliers.bravo._id }, { $set: { 'job.nextAttemptAt': new Date(0) } });
        await world.scheduler.extraction.pump();
      }
      const stored = await world.ctx.c.quoteVersions.findOne({ version: 5, supplierId: world.suppliers.bravo._id });
      expect(stored).toMatchObject({ status: 'failed', failure: { code: 'EXTRACTION_GAVE_UP' }, job: { attempts: 5 } });
    });

    it('requeues a job whose runner died mid-flight', async () => {
      await world.as('bravo').upload(`/api/supplier/invitations/${rfqId}/quotes`).expect(202);
      // Simulate a crash: the job was claimed long ago and never finished.
      await world.ctx.c.quoteVersions.updateOne(
        { version: 6, supplierId: world.suppliers.bravo._id },
        { $set: { status: 'processing', 'job.lockedAt': new Date(Date.now() - 10 * 60_000), 'job.attempts': 1 } },
      );
      await world.scheduler.extraction.pump();
      expect((await world.ctx.c.quoteVersions.findOne({ version: 6, supplierId: world.suppliers.bravo._id }))?.status).toBe('extracted');
    });
  });

  describe('upload gate', () => {
    it('refuses a file that is not a workbook, without creating a version', async () => {
      const before = await world.ctx.c.quoteVersions.countDocuments();
      const text = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`, Buffer.from('just some text'), 'broken.xlsx').expect(400);
      expect(text.body.error.code).toBe('FILE_NOT_A_WORKBOOK');
      const pdf = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`, Buffer.from('%PDF-1.7'), 'quote.pdf').expect(400);
      expect(pdf.body.error.code).toBe('UNSUPPORTED_FILE_TYPE');
      const none = await world.as('alpha').post(`/api/supplier/invitations/${rfqId}/quotes`).expect(400);
      expect(none.body.error.code).toBe('FILE_REQUIRED');
      expect(await world.ctx.c.quoteVersions.countDocuments()).toBe(before);
    });

    it('refuses a file over the size limit', async () => {
      world.ctx.config.MAX_UPLOAD_MB = 30;
      const big = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(31 * 1024 * 1024)]);
      const res = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`, big).expect(413);
      expect(res.body.error.code).toBe('FILE_TOO_LARGE');
    });

    it('keeps a non-ASCII file name intact', async () => {
      const res = await world.as('alpha').upload(`/api/supplier/invitations/${rfqId}/quotes`, undefined, '見積書_2026.xlsx').expect(202);
      expect(res.body.file.name).toBe('見積書_2026.xlsx');
      await world.scheduler.extraction.pump();
      const download = await world.as('alpha').get(`/api/files/${res.body.file.id}/download`).expect(200);
      expect(download.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent('見積書_2026.xlsx')}`);
    });
  });
});
