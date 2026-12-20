import { describe, expect, it } from 'vitest';
import { consistencyOf, liveReasons, needsReview, totalTolerance, type FieldRecord, type MoneyField } from '../../src/domain/quoteMath.js';
import { addCalendarDaysAt, addWorkingDays, isWorkingDay } from '../../src/domain/workingDays.js';
import { findForeignSupplierId } from '../../src/http/egressGuard.js';
import { canonicalJson, GENESIS_HASH, hashEntry } from '../../src/services/audit.js';
import { mayReceive } from '../../src/ws.js';

const field = (value: number | null, extra: Partial<FieldRecord<number>> = {}): FieldRecord<number> => ({
  extracted: { value, confidence: value === null ? 0 : 0.99, reasons: value === null ? [{ code: 'MISSING_VALUE', message: 'empty' }] : [] },
  ...extra,
});

const quote = (values: Partial<Record<MoneyField, number | null>> = {}): Record<MoneyField, FieldRecord<number>> => {
  const v = { material: 10, process: 5, overhead: 3, tooling: 2, logistics: 1, margin: 4, total: 25, ...values };
  return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, field(val)])) as Record<MoneyField, FieldRecord<number>>;
};

describe('working days', () => {
  const tokyo = { zone: 'Asia/Tokyo', holidays: ['2027-01-01'] };

  it('skips weekends', () => {
    // Friday 15 January 2027, 10:00 in Tokyo.
    const friday = new Date('2027-01-15T01:00:00Z');
    expect(addWorkingDays(friday, 1, tokyo).toISOString()).toBe('2027-01-18T01:00:00.000Z');
    expect(addWorkingDays(friday, 2, tokyo).toISOString()).toBe('2027-01-19T01:00:00.000Z');
  });

  it('skips holidays in the plant calendar', () => {
    // Thursday 31 December 2026: Friday 1 January is a holiday, then a weekend.
    const thursday = new Date('2026-12-31T01:00:00Z');
    expect(addWorkingDays(thursday, 1, tokyo).toISOString()).toBe('2027-01-04T01:00:00.000Z');
  });

  it('decides the day in the plant zone, not in UTC', () => {
    // 23:30 UTC on Friday is already Saturday morning in Tokyo.
    expect(isWorkingDay(new Date('2027-01-15T23:30:00Z'), tokyo)).toBe(false);
    expect(isWorkingDay(new Date('2027-01-15T10:00:00Z'), tokyo)).toBe(true);
  });

  it('keeps the local time of day across a daylight-saving change', () => {
    const berlin = { zone: 'Europe/Berlin', holidays: [] };
    // Friday 26 March 2027, 09:00 CET (UTC+1). Clocks go forward on Sunday 28 March.
    const start = new Date('2027-03-26T08:00:00Z');
    // Monday 29 March, 09:00 CEST (UTC+2) is 07:00 UTC: one hour less than 3 x 24 h.
    expect(addWorkingDays(start, 1, berlin).toISOString()).toBe('2027-03-29T07:00:00.000Z');
  });

  it('adds nothing for zero days and refuses negative or fractional counts', () => {
    const start = new Date('2027-01-15T01:00:00Z');
    expect(addWorkingDays(start, 0, tokyo)).toEqual(start);
    expect(() => addWorkingDays(start, -1, tokyo)).toThrow(RangeError);
    expect(() => addWorkingDays(start, 1.5, tokyo)).toThrow(RangeError);
  });

  it('sets the default RFQ deadline at 17:00 in the business zone', () => {
    const deadline = addCalendarDaysAt(new Date('2026-12-20T03:12:00Z'), 21, 'Asia/Tokyo', 17);
    expect(deadline.toISOString()).toBe('2027-01-10T08:00:00.000Z');
  });
});

describe('quote arithmetic', () => {
  it('accepts a total that equals the sum of its components', () => {
    expect(consistencyOf(quote())).toMatchObject({ sum: 25, total: 25, delta: 0, missing: [], ok: true });
  });

  it('tolerates one cent, or 0.1 % on large totals, and nothing more', () => {
    expect(totalTolerance(5)).toBe(0.01);
    expect(totalTolerance(25)).toBe(0.025);
    expect(totalTolerance(50_000)).toBe(50);
    // 25.00 in components: 2 cents off is rounding noise, 3 cents is a mismatch.
    expect(consistencyOf(quote({ total: 25.02 })).ok).toBe(true);
    expect(consistencyOf(quote({ total: 25.03 })).ok).toBe(false);
  });

  it('reports missing components and does not call the total consistent', () => {
    const c = consistencyOf(quote({ overhead: null, logistics: null }));
    expect(c).toMatchObject({ sum: 21, total: 25, delta: 4, missing: ['overhead', 'logistics'], ok: false });
  });

  it('uses the buyer correction, and leaves the extracted value alone', () => {
    const fields = quote({ overhead: null, total: 25 });
    fields.overhead.review = { action: 'corrected', value: 3, by: 'u1', byName: 'Buyer', at: new Date() };
    expect(consistencyOf(fields).ok).toBe(true);
    expect(fields.overhead.extracted.value).toBeNull();
  });

  it('recomputes the total mismatch on effective values', () => {
    const fields = quote({ logistics: null });
    fields.total.extracted.reasons = [{ code: 'TOTAL_MISMATCH', message: 'from the document service' }];
    // While the component is missing, the mismatch is live and names what is missing.
    const before = liveReasons('total', fields.total, consistencyOf(fields));
    expect(before.map((r) => r.code)).toEqual(['TOTAL_MISMATCH']);
    expect(before[0]?.message).toContain('logistics missing');
    // Once the buyer fills it in, the stale reason from extraction disappears.
    fields.logistics.review = { action: 'corrected', value: 1, by: 'u1', byName: 'Buyer', at: new Date() };
    expect(liveReasons('total', fields.total, consistencyOf(fields))).toEqual([]);
  });

  it('raises a mismatch that a correction creates', () => {
    const fields = quote();
    fields.material.review = { action: 'corrected', value: 12, by: 'u1', byName: 'Buyer', at: new Date() };
    const reasons = liveReasons('total', fields.total, consistencyOf(fields));
    expect(reasons.map((r) => r.code)).toEqual(['TOTAL_MISMATCH']);
    expect(needsReview(reasons, fields.total)).toBe(true);
  });

  it('needs review when flagged, missing or low in confidence, until the buyer decides', () => {
    expect(needsReview([], field(10))).toBe(false);
    expect(needsReview([], field(null))).toBe(true);
    expect(needsReview([], { extracted: { value: 10, confidence: 0.6, reasons: [] } })).toBe(true);
    expect(needsReview([{ code: 'X', message: 'x' }], field(10))).toBe(true);
    expect(needsReview([{ code: 'X', message: 'x' }], field(10, { review: { action: 'accepted', by: 'u', byName: 'B', at: new Date() } }))).toBe(false);
  });
});

describe('egress guard scan', () => {
  it('passes a payload that only names the caller', () => {
    expect(findForeignSupplierId({ supplierId: 'a', lines: [{ supplierId: 'a' }], supplierIds: ['a'] }, 'a')).toBeNull();
    expect(findForeignSupplierId([{ id: 'x', name: 'no supplier keys' }], 'a')).toBeNull();
    expect(findForeignSupplierId(null, 'a')).toBeNull();
  });

  it('finds a foreign supplier id at any depth, in objects, arrays and id lists', () => {
    expect(findForeignSupplierId({ supplierId: 'b' }, 'a')).toBe('b');
    expect(findForeignSupplierId({ rows: [{ ok: 1 }, { nested: { supplierId: 'b' } }] }, 'a')).toBe('b');
    expect(findForeignSupplierId({ audience: { supplierIds: ['a', 'c'] } }, 'a')).toBe('c');
  });
});

describe('live update audience', () => {
  const event = (supplierIds: string[], supplierId?: string) => ({ type: 'quote.updated' as const, audience: { staff: true, supplierIds }, supplierId });

  it('delivers staff events to staff only', () => {
    expect(mayReceive({ staff: true, supplierId: null }, event([]))).toBe(true);
    expect(mayReceive({ staff: false, supplierId: 'a' }, event([]))).toBe(false);
  });

  it('delivers a supplier event to that supplier and to no other', () => {
    expect(mayReceive({ staff: false, supplierId: 'a' }, event(['a'], 'a'))).toBe(true);
    expect(mayReceive({ staff: false, supplierId: 'b' }, event(['a'], 'a'))).toBe(false);
  });

  it('drops an event about one supplier even if another supplier is wrongly in its audience', () => {
    expect(mayReceive({ staff: false, supplierId: 'b' }, event(['a', 'b'], 'a'))).toBe(false);
  });

  it('withholds staff-only events from staff when the audience says so', () => {
    expect(mayReceive({ staff: true, supplierId: null }, { type: 'notification.created', audience: { staff: false, supplierIds: ['a'] } })).toBe(false);
  });
});

describe('audit hashing', () => {
  const body = {
    seq: 1,
    at: new Date('2026-12-20T00:00:00.000Z'),
    actor: { kind: 'system' as const, name: 'scheduler' },
    action: 'rfq.status_changed',
    entity: { type: 'rfq', id: 'abc' },
    data: { to: 'closed', from: 'sent' },
  };

  it('is independent of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    expect(hashEntry(GENESIS_HASH, body)).toBe(hashEntry(GENESIS_HASH, { ...body, data: { from: 'sent', to: 'closed' } }));
  });

  it('changes when any part of the entry or its predecessor changes', () => {
    const base = hashEntry(GENESIS_HASH, body);
    expect(hashEntry(GENESIS_HASH, { ...body, data: { ...body.data, to: 'awarded' } })).not.toBe(base);
    expect(hashEntry(GENESIS_HASH, { ...body, at: new Date('2026-12-20T00:00:00.001Z') })).not.toBe(base);
    expect(hashEntry('f'.repeat(64), body)).not.toBe(base);
  });
});
