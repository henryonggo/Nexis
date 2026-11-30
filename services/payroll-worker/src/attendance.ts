export const DEFAULT_TIMEZONE = "Asia/Jakarta";

/**
 * Validate an IANA timezone string and fall back safely to `Asia/Jakarta` (WIB).
 */
export function normalizeTimezone(timeZone: string | null | undefined): string {
  const candidate = timeZone?.trim();
  if (!candidate) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate }).format(new Date(0));
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/**
 * Format a `timestamptz` string or Date as `YYYY-MM-DD` in the company timezone.
 */
export function formatDateInTimezone(
  timestamptz: string | Date,
  timeZone: string | null | undefined = DEFAULT_TIMEZONE,
): string {
  const tz = normalizeTimezone(timeZone);
  const d = typeof timestamptz === "string" ? new Date(timestamptz) : timestamptz;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/**
 * Compute conservative UTC query bounds (±14h buffer) around a local calendar
 * period `[startDateStr, endDateStr]` so early-morning punches in UTC+7/+8/+9
 * (WIB/WITA/WIT) on the 1st of the month are never dropped by a naive UTC filter.
 */
export function attendanceQueryUtcBounds(
  startDateStr: string,
  endDateStr: string,
): { fromUtc: string; toUtc: string } {
  const BUFFER_MS = 14 * 60 * 60 * 1000;
  const startMs = Date.parse(`${startDateStr}T00:00:00.000Z`) - BUFFER_MS;
  const endMs = Date.parse(`${endDateStr}T23:59:59.999Z`) + BUFFER_MS;
  return {
    fromUtc: new Date(startMs).toISOString(),
    toUtc: new Date(endMs).toISOString(),
  };
}

/**
 * Group attendance events by `employee_id`, counting distinct local calendar
 * dates strictly inside `[startDateStr, endDateStr]` in `timeZone`.
 */
export function countAttendanceDaysByEmployee(
  records: readonly { employee_id: string | null; event_at: string | null }[],
  startDateStr: string,
  endDateStr: string,
  timeZone: string | null | undefined = DEFAULT_TIMEZONE,
): Map<string, Set<string>> {
  const tz = normalizeTimezone(timeZone);
  const attendanceByEmployee = new Map<string, Set<string>>();

  for (const record of records) {
    if (!record.employee_id || !record.event_at) continue;
    const localDate = formatDateInTimezone(record.event_at, tz);
    if (localDate < startDateStr || localDate > endDateStr) continue;
    let dates = attendanceByEmployee.get(record.employee_id);
    if (!dates) {
      dates = new Set<string>();
      attendanceByEmployee.set(record.employee_id, dates);
    }
    dates.add(localDate);
  }

  return attendanceByEmployee;
}
