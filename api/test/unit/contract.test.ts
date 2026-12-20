import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { consistencyOf, liveReasons, MONEY_FIELDS, needsReview, type FieldRecord, type MoneyField } from '../../src/domain/quoteMath.js';
import { extractionResultSchema } from '../../src/services/documentService.js';

/**
 * The files in /contracts are real responses of the Python document service for the three sample
 * workbooks. Its own test suite regenerates and checks them. This suite checks that the API's schema
 * accepts every one of them unchanged, so the two services cannot drift apart unnoticed.
 */
const CONTRACTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'contracts');
const load = (name: string): unknown => JSON.parse(readFileSync(path.join(CONTRACTS, name), 'utf8'));

const FILES = ['extraction.sample-1-clean.json', 'extraction.sample-2-reordered-renamed.json', 'extraction.sample-3-missing-inconsistent.json'];

describe('document service contract', () => {
  it.each(FILES)('%s is accepted by the API schema with nothing dropped', (file) => {
    const raw = load(file);
    // Equality after parsing means the schema knows every field the service sends.
    expect(extractionResultSchema.parse(raw)).toEqual(raw);
  });

  it('rejects a response that breaks the contract', () => {
    const raw = load(FILES[0] as string) as { lines: { fields: Record<string, unknown> }[] };
    delete raw.lines[0]?.fields.tooling;
    expect(extractionResultSchema.safeParse(raw).success).toBe(false);
    expect(extractionResultSchema.safeParse({ ...(load(FILES[0] as string) as object), currency: { value: 'EUR', confidence: 1.5, reasons: [] } }).success).toBe(false);
  });

  it('turns the flagged sample into exactly four figures for the buyer to settle', () => {
    const result = extractionResultSchema.parse(load(FILES[2] as string));
    const line = result.lines[0];
    if (!line) throw new Error('no line');
    const fields = Object.fromEntries(MONEY_FIELDS.map((name) => [name, { extracted: line.fields[name] }])) as Record<MoneyField, FieldRecord<number>>;
    const consistency = consistencyOf(fields);
    const open = MONEY_FIELDS.filter((name) => needsReview(liveReasons(name, fields[name], consistency), fields[name]));
    expect(open).toEqual(['overhead', 'logistics', 'total']);
    expect(needsReview(result.currency.reasons, { extracted: result.currency })).toBe(true);
    expect(consistency).toMatchObject({ sum: 29.1, total: 41, delta: 11.9, missing: ['overhead', 'logistics'], ok: false });
    // The API recomputes the same mismatch the service reported.
    expect(line.fields.total.reasons[0]?.params).toMatchObject({ sum: consistency.sum, delta: consistency.delta });
  });

  it('finds nothing to settle in the clean and the re-ordered samples', () => {
    for (const file of FILES.slice(0, 2)) {
      const result = extractionResultSchema.parse(load(file));
      for (const line of result.lines) {
        const fields = Object.fromEntries(MONEY_FIELDS.map((name) => [name, { extracted: line.fields[name] }])) as Record<MoneyField, FieldRecord<number>>;
        const consistency = consistencyOf(fields);
        expect(consistency.ok).toBe(true);
        expect(MONEY_FIELDS.filter((name) => needsReview(liveReasons(name, fields[name], consistency), fields[name]))).toEqual([]);
      }
      expect(needsReview(result.currency.reasons, { extracted: result.currency })).toBe(false);
    }
  });
});
