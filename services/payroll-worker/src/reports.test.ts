import { describe, expect, it } from "vitest";
import { buildReportSheet, sanitizeSpreadsheetCell, type ReportPayrollItem } from "./reports";

const SAMPLE_ITEMS: ReportPayrollItem[] = [
  {
    base_salary: 10_000_000,
    allowances: 1_000_000,
    overtime_pay: 500_000,
    gross_pay: 11_500_000,
    bpjs_kes_employee: 110_000,
    bpjs_kes_employer: 440_000,
    jht_employee: 220_000,
    jht_employer: 407_000,
    jp_employee: 105_474,
    jp_employer: 210_948,
    jkk_employer: 59_400,
    jkm_employer: 33_000,
    pph21: 345_000,
    net_pay: 10_719_526,
    loan_deduction: 0,
    breakdown: {
      variableEarnings: 0,
      reimbursementNonTaxable: 250_000,
      nonTaxableEarnings: 0,
      manualDeduction: 0,
    },
    employees: {
      employee_no: "EMP-001",
      full_name: "Budi Santoso",
      department: "Operasional",
      position: "Supervisor",
      tax_profile: [{ npwp: "1234567890123456", ktp: "3171010101900001" }],
    },
  },
  {
    base_salary: 6_000_000,
    allowances: 500_000,
    overtime_pay: 0,
    gross_pay: 6_500_000,
    bpjs_kes_employee: 65_000,
    bpjs_kes_employer: 260_000,
    jht_employee: 130_000,
    jht_employer: 240_500,
    jp_employee: 65_000,
    jp_employer: 130_000,
    jkk_employer: 35_100,
    jkm_employer: 19_500,
    pph21: 65_000,
    net_pay: 6_175_000,
    loan_deduction: 0,
    breakdown: {},
    employees: {
      employee_no: "EMP-002",
      full_name: "=cmd|' /C calc'!A0",
      department: "+Finance",
      position: "@Analyst",
      tax_profile: { npwp: null, ktp: "3171010101900002" },
    },
  },
];

describe("payroll-worker XLSX report builder", () => {
  it("neutralizes spreadsheet formula prefixes without altering numbers or safe text", () => {
    expect(sanitizeSpreadsheetCell("=SUM(A1:A5)")).toBe("'=SUM(A1:A5)");
    expect(sanitizeSpreadsheetCell("+1234")).toBe("'+1234");
    expect(sanitizeSpreadsheetCell("@import")).toBe("'@import");
    expect(sanitizeSpreadsheetCell("-cmd")).toBe("'-cmd");
    expect(sanitizeSpreadsheetCell("-100")).toBe("-100");
    expect(sanitizeSpreadsheetCell(-100)).toBe(-100);
    expect(sanitizeSpreadsheetCell("Budi Santoso")).toBe("Budi Santoso");
  });

  it("builds payroll_summary with exact integer totals and sanitized cells", () => {
    const { sheetName, rows } = buildReportSheet({
      reportType: "payroll_summary",
      companyName: "CV Agri Pangan Global",
      periodMonth: 7,
      periodYear: 2026,
      items: SAMPLE_ITEMS,
    });

    expect(sheetName).toBe("Payroll Summary");
    // Row 6 (index 6) is employee 2 with formula-injection strings sanitized
    expect(rows[6]![2]).toBe("'=cmd|' /C calc'!A0");
    expect(rows[6]![3]).toBe("'+Finance");
    expect(rows[6]![4]).toBe("'@Analyst");
    // TOTAL row
    const totalRow = rows[rows.length - 1]!;
    expect(totalRow[0]).toBe("TOTAL");
    expect(totalRow[10]).toBe(18_000_000); // totalGross
    expect(totalRow[14]).toBe(410_000); // totalPph
    expect(totalRow[17]).toBe(16_894_526); // totalNet
  });

  it("builds bpjs_contribution, pph21_ebupot, and bpjs_sipp cleanly", () => {
    const bpjs = buildReportSheet({
      reportType: "bpjs_contribution",
      companyName: "CV Agri Pangan Global",
      periodMonth: 7,
      periodYear: 2026,
      items: SAMPLE_ITEMS,
    });
    expect(bpjs.sheetName).toBe("BPJS Contributions");
    const bpjsTotal = bpjs.rows[bpjs.rows.length - 1]!;
    expect(bpjsTotal[2]).toBe(17_500_000); // totalWage = 11M + 6.5M

    const ebupot = buildReportSheet({
      reportType: "pph21_ebupot",
      companyName: "CV Agri Pangan Global",
      periodMonth: 7,
      periodYear: 2026,
      items: SAMPLE_ITEMS,
    });
    expect(ebupot.sheetName).toBe("e-Bupot PPh 21");
    expect(ebupot.rows[1]).toEqual([
      "07",
      2026,
      0,
      "1234567890123456",
      "Budi Santoso",
      "21-100-01",
      11_500_000,
      345_000,
    ]);
    expect(ebupot.rows[2]![3]).toBe("3171010101900002"); // falls back to KTP when NPWP is null

    const sipp = buildReportSheet({
      reportType: "bpjs_sipp",
      companyName: "CV Agri Pangan Global",
      periodMonth: 7,
      periodYear: 2026,
      items: SAMPLE_ITEMS,
    });
    expect(sipp.sheetName).toBe("SIPP Upload Upah");
    expect(sipp.rows[1]).toEqual(["3171010101900001", "", "Budi Santoso", 11_000_000]);
  });

  it("throws on unsupported report types", () => {
    expect(() =>
      buildReportSheet({
        reportType: "unknown_type",
        companyName: "Co",
        periodMonth: 7,
        periodYear: 2026,
        items: SAMPLE_ITEMS,
      }),
    ).toThrow(/Unsupported report type/);
  });
});
