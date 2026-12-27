import type { MoneyField, RfqStatus, SupplierState } from './api';

const LOCALE = 'en-GB';

function formatter(timeZone?: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(LOCALE, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}),
  });
}

/** Date and time in the reader's own zone, or in the named zone (with its abbreviation) when one is given. */
export function fmtDateTime(value: string | Date | null | undefined, timeZone?: string): string {
  if (!value) return '';
  const date = typeof value === 'string' ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? '' : formatter(timeZone).format(date);
}

export function fmtNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined) return '';
  return new Intl.NumberFormat(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 4) }).format(value);
}

export function fmtInt(value: number): string {
  return new Intl.NumberFormat(LOCALE).format(value);
}

/** Decimal units (1 MB = 1,000,000 bytes), the same as the model report and the upload limit text. */
export function fmtBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} kB`;
  return `${bytes} B`;
}

/** "3 d 4 h", "5 h 12 min", "12 min". */
export function fmtSpan(ms: number): string {
  const minutes = Math.max(0, Math.floor(Math.abs(ms) / 60_000));
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}

export const RFQ_STATUS_LABEL: Record<RfqStatus, string> = {
  draft: 'Draft',
  pending_approval: 'Waiting for approval',
  approved: 'Approved, not sent',
  sent: 'Sent',
  closed: 'Closed',
  award_pending: 'Award waiting for approval',
  awarded: 'Awarded',
};

export const SUPPLIER_STATE_LABEL: Record<SupplierState, string> = {
  candidate: 'Candidate',
  approved: 'Approved',
  active: 'Active',
  blocked: 'Blocked',
};

export const FIELD_LABEL: Record<MoneyField, string> = {
  material: 'Material',
  process: 'Process',
  overhead: 'Overhead',
  tooling: 'Tooling',
  logistics: 'Logistics',
  margin: 'Margin',
  total: 'Total unit price',
};

/** Turns "supplier.state_changed" into "Supplier state changed" for the audit page. */
export function humanise(code: string): string {
  const text = code.replace(/[._]/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
