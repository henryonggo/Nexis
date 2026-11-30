/**
 * Shared test fixtures. Reference rows mirror supabase/seed.sql (same values
 * as packages/payroll/src/config.test.ts) so these tests double as a contract
 * check against the seeded rates.
 */

export const COMPANY_ID = "10000000-0000-0000-0000-000000000001";
export const EMP_BUDI = "20000000-0000-0000-0000-000000000001";
export const EMP_SITI = "20000000-0000-0000-0000-000000000002";
export const EMP_AGUS = "20000000-0000-0000-0000-000000000003";

export const EMPLOYEES = [
  {
    id: EMP_BUDI,
    company_id: COMPANY_ID,
    employee_no: "BW-001",
    full_name: "Budi Santoso",
    status: "active",
    join_date: "2024-03-01",
  },
  {
    id: EMP_SITI,
    company_id: COMPANY_ID,
    employee_no: "BW-002",
    full_name: "Siti Rahayu",
    status: "active",
    join_date: "2025-01-15",
  },
  {
    id: EMP_AGUS,
    company_id: COMPANY_ID,
    employee_no: "BW-003",
    full_name: "Agus Wijaya",
    status: "inactive",
    join_date: "2023-06-01",
  },
];

export const COMPENSATION = [
  {
    company_id: COMPANY_ID,
    employee_id: EMP_BUDI,
    base_salary: 10_000_000,
    pay_frequency: "monthly",
    fixed_allowances: 0,
    bpjs_kes_enrolled: true,
    jht_enrolled: true,
    jp_enrolled: true,
    effective_from: "2025-01-01",
  },
];

export const TAX_PROFILES = [
  {
    company_id: COMPANY_ID,
    employee_id: EMP_BUDI,
    ptkp_status: "TK/0",
    has_npwp: true,
  },
];

export const COMPANY_SETTINGS = [
  { company_id: COMPANY_ID, jkk_risk_class: "low" },
];

const REF = { effective_from: "2024-01-01", effective_to: null };

export const BPJS_CONFIG = [
  { key: "kes_employee", rate_bps: 100, amount: null, ...REF },
  { key: "kes_employer", rate_bps: 400, amount: null, ...REF },
  { key: "jht_employee", rate_bps: 200, amount: null, ...REF },
  { key: "jht_employer", rate_bps: 370, amount: null, ...REF },
  { key: "jp_employee", rate_bps: 100, amount: null, ...REF },
  { key: "jp_employer", rate_bps: 200, amount: null, ...REF },
  { key: "jkm_employer", rate_bps: 30, amount: null, ...REF },
  { key: "kes_cap", rate_bps: null, amount: 12_000_000, ...REF },
  { key: "jp_cap", rate_bps: null, amount: 10_547_400, ...REF },
  { key: "jkk_very_low", rate_bps: 24, amount: null, ...REF },
  { key: "jkk_low", rate_bps: 54, amount: null, ...REF },
  { key: "jkk_medium", rate_bps: 89, amount: null, ...REF },
  { key: "jkk_high", rate_bps: 127, amount: null, ...REF },
  { key: "jkk_very_high", rate_bps: 174, amount: null, ...REF },
];

// B/C nonzero bands mirror the first nonzero rows of the real ter_rates seed
// (supabase/seed.sql) — the tool-layer fixtures only exercised the 0% band
// for these two categories until NEXT-2 (docs/pivot/ROADMAP.md).
export const TER_RATES = [
  { category: "A", income_lower: 0, rate_bps: 0, ...REF },
  { category: "A", income_lower: 5_400_001, rate_bps: 25, ...REF },
  { category: "A", income_lower: 5_650_001, rate_bps: 50, ...REF },
  { category: "A", income_lower: 5_950_001, rate_bps: 75, ...REF },
  { category: "B", income_lower: 0, rate_bps: 0, ...REF },
  { category: "B", income_lower: 6_200_001, rate_bps: 25, ...REF },
  { category: "B", income_lower: 6_500_001, rate_bps: 50, ...REF },
  { category: "C", income_lower: 0, rate_bps: 0, ...REF },
  { category: "C", income_lower: 6_600_001, rate_bps: 25, ...REF },
  { category: "C", income_lower: 6_950_001, rate_bps: 50, ...REF },
];

export const PTKP_RATES = [
  { status: "TK/0", annual_amount: 54_000_000, ...REF },
  { status: "TK/1", annual_amount: 58_500_000, ...REF },
  { status: "TK/2", annual_amount: 63_000_000, ...REF },
  { status: "TK/3", annual_amount: 67_500_000, ...REF },
  { status: "K/0", annual_amount: 58_500_000, ...REF },
  { status: "K/1", annual_amount: 63_000_000, ...REF },
  { status: "K/2", annual_amount: 67_500_000, ...REF },
  { status: "K/3", annual_amount: 72_000_000, ...REF },
];

export const TAX_BRACKETS = [
  { lower_bound: 0, upper_bound: 60_000_000, rate_bps: 500, ...REF },
  { lower_bound: 60_000_000, upper_bound: 250_000_000, rate_bps: 1_500, ...REF },
  { lower_bound: 250_000_000, upper_bound: 500_000_000, rate_bps: 2_500, ...REF },
  { lower_bound: 500_000_000, upper_bound: 5_000_000_000, rate_bps: 3_000, ...REF },
  { lower_bound: 5_000_000_000, upper_bound: null, rate_bps: 3_500, ...REF },
];

/**
 * Every table the read-only and draft tools touch, in a consistent happy state.
 * Deep-cloned so a test mutating a row can't leak into the next test.
 */
export function baseTables() {
  return structuredClone({
    employees: EMPLOYEES,
    compensation: COMPENSATION,
    tax_profile: TAX_PROFILES,
    company_settings: COMPANY_SETTINGS,
    bpjs_config: BPJS_CONFIG,
    ter_rates: TER_RATES,
    ptkp_rates: PTKP_RATES,
    tax_brackets: TAX_BRACKETS,
    payroll_runs: [] as Record<string, unknown>[],
    payroll_items: [] as Record<string, unknown>[],
    overtime_entries: [] as Record<string, unknown>[],
    custom_earning_types: [] as Record<string, unknown>[],
    employee_earning: [] as Record<string, unknown>[],
    employee_earning_group: [] as Record<string, unknown>[],
  });
}
