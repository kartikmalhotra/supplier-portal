import { DateTime } from 'luxon';

/**
 * Working-day arithmetic for internal time limits (for example "approve within 2 working days").
 *
 * Supplier-facing deadlines are plain instants: an RFQ closes at one moment for every supplier,
 * whatever their time zone. Only internal service levels count working days, and they count them
 * in the calendar of the plant that owns the work.
 */
export interface BusinessCalendar {
  /** IANA time zone of the plant, for example "Asia/Tokyo". */
  zone: string;
  /** Public holidays as ISO dates (yyyy-mm-dd) in that zone. */
  holidays: readonly string[];
  /** Luxon weekday numbers that are not worked. Monday is 1. Defaults to Saturday and Sunday. */
  weekend?: readonly number[];
}

const DEFAULT_WEEKEND = [6, 7];

export function isWorkingDay(instant: Date, calendar: BusinessCalendar): boolean {
  const local = DateTime.fromJSDate(instant, { zone: calendar.zone });
  return isWorkingLocalDay(local, calendar);
}

function isWorkingLocalDay(local: DateTime, calendar: BusinessCalendar): boolean {
  const weekend = calendar.weekend ?? DEFAULT_WEEKEND;
  if (weekend.includes(local.weekday)) return false;
  const iso = local.toISODate();
  return iso === null || !calendar.holidays.includes(iso);
}

/**
 * The instant `days` working days after `start`, at the same local time of day in the calendar's zone.
 * Adding days in the zone (not 24-hour blocks) keeps the local time across daylight-saving changes.
 */
export function addWorkingDays(start: Date, days: number, calendar: BusinessCalendar): Date {
  if (!Number.isInteger(days) || days < 0) throw new RangeError('days must be a non-negative integer');
  let local = DateTime.fromJSDate(start, { zone: calendar.zone });
  if (!local.isValid) throw new RangeError(`Invalid time zone: ${calendar.zone}`);
  let remaining = days;
  while (remaining > 0) {
    local = local.plus({ days: 1 });
    if (isWorkingLocalDay(local, calendar)) remaining -= 1;
  }
  return local.toJSDate();
}

/** Calendar days from `start`, landing at `hour`:00 local time in `zone`. Used for the default RFQ deadline. */
export function addCalendarDaysAt(start: Date, days: number, zone: string, hour: number): Date {
  const local = DateTime.fromJSDate(start, { zone }).plus({ days }).set({ hour, minute: 0, second: 0, millisecond: 0 });
  if (!local.isValid) throw new RangeError(`Invalid time zone: ${zone}`);
  return local.toJSDate();
}
