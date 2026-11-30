/**
 * Re-export weekly work-schedule and proration primitives from `@nexis/payroll`
 * (ADR 0006 follow-up — one statutory source across engine, agent-tools, worker,
 * and web UI).
 */
export {
  WEEKDAYS,
  DEFAULT_WORK_DAYS,
  normalizeWorkDays,
  isoWeekday,
  isExpectedWorkday,
  expectedWorkdaysInMonth,
  expectedWorkdaysFrom,
  hireProrationFactor,
  prorateByFactor,
  type WeekdayMeta,
  type HireProrationFactor,
} from "@nexis/payroll";
