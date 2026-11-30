import { describe, expect, it } from "vitest";
import {
  attendanceQueryUtcBounds,
  countAttendanceDaysByEmployee,
  DEFAULT_TIMEZONE,
  formatDateInTimezone,
  normalizeTimezone,
} from "./attendance";

describe("payroll-worker timezone-aware attendance counting", () => {
  it("normalizes valid IANA timezones and falls back to Asia/Jakarta", () => {
    expect(normalizeTimezone("Asia/Makassar")).toBe("Asia/Makassar");
    expect(normalizeTimezone("Asia/Jayapura")).toBe("Asia/Jayapura");
    expect(normalizeTimezone(null)).toBe(DEFAULT_TIMEZONE);
    expect(normalizeTimezone("")).toBe(DEFAULT_TIMEZONE);
    expect(normalizeTimezone("Not/A_Timezone")).toBe(DEFAULT_TIMEZONE);
  });

  it("widens UTC query bounds to capture early-morning WIB/WITA/WIT punches on the 1st", () => {
    const { fromUtc, toUtc } = attendanceQueryUtcBounds("2026-07-01", "2026-07-31");
    // 2026-07-01 06:30 WIB = 2026-06-30T23:30:00.000Z — must be inside [fromUtc, toUtc]
    expect("2026-06-30T23:30:00.000Z" >= fromUtc).toBe(true);
    expect("2026-07-31T16:59:59.000Z" <= toUtc).toBe(true);
  });

  it("counts early-morning WIB punches on the 1st and excludes next-month early-morning punches", () => {
    const records = [
      // 2026-06-30 23:30 WIB -> 2026-06-30 (prior month, EXCLUDE)
      { employee_id: "emp-1", event_at: "2026-06-30T16:30:00Z" },
      // 2026-07-01 06:30 WIB -> 2026-07-01 (1st of July in WIB, INCLUDE!)
      { employee_id: "emp-1", event_at: "2026-06-30T23:30:00Z" },
      // 2026-07-01 17:30 WIB -> same local date 2026-07-01 (deduped)
      { employee_id: "emp-1", event_at: "2026-07-01T10:30:00Z" },
      // 2026-07-31 23:00 WIB -> 2026-07-31 (last day of July, INCLUDE)
      { employee_id: "emp-1", event_at: "2026-07-31T16:00:00Z" },
      // 2026-08-01 00:30 WIB -> 2026-08-01 (next month in WIB even though UTC is July 31, EXCLUDE!)
      { employee_id: "emp-1", event_at: "2026-07-31T17:30:00Z" },
    ];

    const grouped = countAttendanceDaysByEmployee(records, "2026-07-01", "2026-07-31", "Asia/Jakarta");
    expect([...(grouped.get("emp-1") ?? [])].sort()).toEqual(["2026-07-01", "2026-07-31"]);
  });

  it("respects WITA (UTC+8) and WIT (UTC+9) company timezones", () => {
    // 2026-06-30T15:30:00Z is:
    //  - 2026-06-30 22:30 in WIB (UTC+7)
    //  - 2026-06-30 23:30 in WITA (UTC+8)
    //  - 2026-07-01 00:30 in WIT (UTC+9)
    expect(formatDateInTimezone("2026-06-30T15:30:00Z", "Asia/Jakarta")).toBe("2026-06-30");
    expect(formatDateInTimezone("2026-06-30T15:30:00Z", "Asia/Makassar")).toBe("2026-06-30");
    expect(formatDateInTimezone("2026-06-30T15:30:00Z", "Asia/Jayapura")).toBe("2026-07-01");
  });
});
