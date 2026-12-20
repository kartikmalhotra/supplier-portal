/**
 * Cost breakdown fields and the arithmetic the buyer's review depends on. Pure.
 *
 * The document service applies the same total rule to the values it extracts. The API applies it
 * again to the effective values, because a buyer correction can create or clear a mismatch.
 */
export const COMPONENT_FIELDS = ['material', 'process', 'overhead', 'tooling', 'logistics', 'margin'] as const;
export const MONEY_FIELDS = [...COMPONENT_FIELDS, 'total'] as const;
export type ComponentField = (typeof COMPONENT_FIELDS)[number];
export type MoneyField = (typeof MONEY_FIELDS)[number];

export interface Reason {
  /** Stable code, for example MISSING_VALUE. The front end localises by code. */
  code: string;
  message: string;
  params?: Record<string, unknown> | null;
}

export interface Extracted<T> {
  value: T | null;
  /** The cell content as found, when it differs from `value` (for example "12,50" or "TBD"). */
  raw?: string | null;
  /** 0 to 1. A heuristic score, not a calibrated probability. */
  confidence: number;
  reasons: Reason[];
  source?: { sheet: string; cell: string; header?: string | null } | null;
}

export interface Review<T> {
  action: 'corrected' | 'accepted';
  /** Present when action is "corrected". The extracted value is never overwritten. */
  value?: T;
  by: string;
  byName: string;
  at: Date;
  note?: string;
}

export interface FieldRecord<T> {
  extracted: Extracted<T>;
  review?: Review<T>;
}

export const CONFIDENCE_THRESHOLD = 0.8;

/** Same rule as docsvc/app/validate.py: one cent, or 0.1 % of the total if that is larger. */
export function totalTolerance(total: number): number {
  return Math.max(0.01, Math.abs(total) * 0.001);
}

export function effectiveValue<T>(field: FieldRecord<T>): T | null {
  if (field.review?.action === 'corrected') return field.review.value ?? null;
  return field.extracted.value;
}

export interface Consistency {
  /** Sum of the components that have a value. */
  sum: number;
  total: number | null;
  /** total minus sum; null when there is no total. */
  delta: number | null;
  missing: ComponentField[];
  ok: boolean;
}

export function consistencyOf(fields: Record<MoneyField, FieldRecord<number>>): Consistency {
  const missing: ComponentField[] = [];
  let sum = 0;
  for (const name of COMPONENT_FIELDS) {
    const v = effectiveValue(fields[name]);
    if (v === null) missing.push(name);
    else sum += v;
  }
  sum = round4(sum);
  const total = effectiveValue(fields.total);
  const delta = total === null ? null : round4(total - sum);
  const ok = total !== null && missing.length === 0 && Math.abs(delta ?? 0) <= totalTolerance(total);
  return { sum, total, delta, missing, ok };
}

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Reason codes that describe the total-versus-components check. They are recomputed on effective values. */
const TOTAL_CHECK_CODES = new Set(['TOTAL_MISMATCH']);

/**
 * Reasons a field still shows after buyer corrections are taken into account.
 * For `total`, the extraction-time mismatch is replaced by the live check.
 */
export function liveReasons(
  name: MoneyField,
  field: FieldRecord<number>,
  consistency: Consistency,
): Reason[] {
  if (name !== 'total') return field.extracted.reasons;
  const kept = field.extracted.reasons.filter((r) => !TOTAL_CHECK_CODES.has(r.code));
  if (consistency.total !== null && !consistency.ok) {
    kept.push({
      code: 'TOTAL_MISMATCH',
      message:
        consistency.missing.length > 0
          ? `Total ${consistency.total} cannot be checked: ${consistency.missing.join(', ')} missing. Known components sum to ${consistency.sum}.`
          : `Total ${consistency.total} differs from the sum of its components ${consistency.sum} by ${consistency.delta}.`,
      params: { total: consistency.total, sum: consistency.sum, delta: consistency.delta, missing: consistency.missing },
    });
  }
  return kept;
}

/** A field needs the buyer when it is doubtful and nobody has corrected or accepted it yet. */
export function needsReview(reasons: Reason[], field: FieldRecord<unknown>): boolean {
  if (field.review) return false;
  return reasons.length > 0 || field.extracted.confidence < CONFIDENCE_THRESHOLD || field.extracted.value === null;
}
