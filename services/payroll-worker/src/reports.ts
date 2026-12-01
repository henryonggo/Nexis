export interface ReportTaxProfile {
  npwp?: string | null;
  ktp?: string | null;
}

export interface ReportEmployee {
  employee_no?: string | null;
  full_name?: string | null;
  department?: string | null;
  position?: string | null;
  tax_profile?: ReportTaxProfile | ReportTaxProfile[] | null;
}

export interface ReportPayrollItem {
  base_salary: number | string;
  allowances: number | string;
  overtime_pay: number | string;
  gross_pay: number | string;
  bpjs_kes_employee: number | string;
  bpjs_kes_employer: number | string;
  jht_employee: number | string;
  jht_employer: number | string;
  jp_employee: number | string;
  jp_employer: number | string;
  jkk_employer: number | string;
  jkm_employer: number | string;
  pph21: number | string;
  net_pay: number | string;
  loan_deduction?: number | string | null;
  breakdown?: Record<string, unknown> | null;
  employees?: ReportEmployee | null;
}

export type ReportCell = string | number;

/**
 * Neutralize spreadsheet formula injection (`=`, `+`, `@`, tab/CR, or leading
 * `-` on non-numeric strings) before writing user-controlled strings to XLSX.
 */
export function sanitizeSpreadsheetCell(value: ReportCell): ReportCell {
  if (typeof value !== "string") return value;
  const isFormulaStart =
    /^[=+@\t\r]/.test(value) || (value.startsWith("-") && !/^-\d+(\.\d+)?$/.test(value));
  return isFormulaStart ? `'${value}` : value;
}

function resolveTax(emp: ReportEmployee | null | undefined): ReportTaxProfile {
  if (!emp?.tax_profile) return {};
  return (Array.isArray(emp.tax_profile) ? emp.tax_profile[0] : emp.tax_profile) || {};
}

export function buildReportSheet(args: {
  reportType: string;
  companyName: string;
  periodMonth: number;
  periodYear: number;
  items: readonly ReportPayrollItem[];
}): { sheetName: string; rows: ReportCell[][] } {
  const { reportType, companyName, periodMonth, periodYear, items } = args;
  const runPeriod = `${periodMonth}/${periodYear}`;

  let sheetName: string;
  let rawRows: ReportCell[][];

  if (reportType === "payroll_summary") {
    sheetName = "Payroll Summary";
    rawRows = [
      ["PAYROLL SUMMARY REPORT"],
      [`Company: ${companyName}`],
      [`Period: ${runPeriod}`],
      [],
      [
        "No",
        "Employee No",
        "Employee Name",
        "Department",
        "Position",
        "Base Salary",
        "Allowances",
        "Overtime Pay",
        "Taxable Reimbursement",
        "Non-Taxable Additions",
        "Gross Pay",
        "BPJS Kes Employee",
        "BPJS JHT Employee",
        "BPJS JP Employee",
        "PPh 21",
        "Loan & Manual Deductions",
        "Total Deductions",
        "Net Pay",
      ],
    ];

    let idx = 1;
    let totalBase = 0;
    let totalAllow = 0;
    let totalOt = 0;
    let totalTaxReim = 0;
    let totalNonTaxAdd = 0;
    let totalGross = 0;
    let totalBpjsKes = 0;
    let totalJht = 0;
    let totalJp = 0;
    let totalPph = 0;
    let totalOtherDed = 0;
    let totalDeduct = 0;
    let totalNet = 0;

    for (const item of items) {
      const emp = item.employees || {};
      const breakdown = (item.breakdown || {}) as Record<string, unknown>;
      const base = Number(item.base_salary);
      const allow = Number(item.allowances);
      const ot = Number(item.overtime_pay);
      const taxReim = Number(breakdown.variableEarnings || 0);
      const nonTaxAdd =
        Number(breakdown.reimbursementNonTaxable || 0) + Number(breakdown.nonTaxableEarnings || 0);
      const gross = Number(item.gross_pay);
      const bpjsKes = Number(item.bpjs_kes_employee);
      const jht = Number(item.jht_employee);
      const jp = Number(item.jp_employee);
      const pph = Number(item.pph21);
      const otherDed = Number(item.loan_deduction || 0) + Number(breakdown.manualDeduction || 0);
      const deduct = bpjsKes + jht + jp + pph + otherDed;
      const net = Number(item.net_pay);

      totalBase += base;
      totalAllow += allow;
      totalOt += ot;
      totalTaxReim += taxReim;
      totalNonTaxAdd += nonTaxAdd;
      totalGross += gross;
      totalBpjsKes += bpjsKes;
      totalJht += jht;
      totalJp += jp;
      totalPph += pph;
      totalOtherDed += otherDed;
      totalDeduct += deduct;
      totalNet += net;

      rawRows.push([
        idx++,
        emp.employee_no || "",
        emp.full_name || "",
        emp.department || "",
        emp.position || "",
        base,
        allow,
        ot,
        taxReim,
        nonTaxAdd,
        gross,
        bpjsKes,
        jht,
        jp,
        pph,
        otherDed,
        deduct,
        net,
      ]);
    }

    rawRows.push([
      "TOTAL",
      "",
      "",
      "",
      "",
      totalBase,
      totalAllow,
      totalOt,
      totalTaxReim,
      totalNonTaxAdd,
      totalGross,
      totalBpjsKes,
      totalJht,
      totalJp,
      totalPph,
      totalOtherDed,
      totalDeduct,
      totalNet,
    ]);
  } else if (reportType === "bpjs_contribution") {
    sheetName = "BPJS Contributions";
    rawRows = [
      ["BPJS CONTRIBUTION REPORT"],
      [`Company: ${companyName}`],
      [`Period: ${runPeriod}`],
      [],
      [
        "No",
        "Employee Name",
        "Wage (Upah)",
        "BPJS Kes Employee (1%)",
        "BPJS Kes Employer (4%)",
        "BPJS JHT Employee (2%)",
        "BPJS JHT Employer (3.7%)",
        "BPJS JP Employee (1%)",
        "BPJS JP Employer (2%)",
        "BPJS JKK Employer",
        "BPJS JKM Employer (0.3%)",
        "Total Employee Cost",
        "Total Employer Cost",
        "Total Contribution",
      ],
    ];

    let idx = 1;
    let totalWage = 0;
    let totalKesEe = 0;
    let totalKesEr = 0;
    let totalJhtEe = 0;
    let totalJhtEr = 0;
    let totalJpEe = 0;
    let totalJpEr = 0;
    let totalJkkEr = 0;
    let totalJkmEr = 0;
    let totalCostEe = 0;
    let totalCostEr = 0;
    let totalAll = 0;

    for (const item of items) {
      const emp = item.employees || {};
      const wage = Number(item.base_salary) + Number(item.allowances);
      const kesEe = Number(item.bpjs_kes_employee);
      const kesEr = Number(item.bpjs_kes_employer);
      const jhtEe = Number(item.jht_employee);
      const jhtEr = Number(item.jht_employer);
      const jpEe = Number(item.jp_employee);
      const jpEr = Number(item.jp_employer);
      const jkkEr = Number(item.jkk_employer);
      const jkmEr = Number(item.jkm_employer);

      const costEe = kesEe + jhtEe + jpEe;
      const costEr = kesEr + jhtEr + jpEr + jkkEr + jkmEr;
      const total = costEe + costEr;

      totalWage += wage;
      totalKesEe += kesEe;
      totalKesEr += kesEr;
      totalJhtEe += jhtEe;
      totalJhtEr += jhtEr;
      totalJpEe += jpEe;
      totalJpEr += jpEr;
      totalJkkEr += jkkEr;
      totalJkmEr += jkmEr;
      totalCostEe += costEe;
      totalCostEr += costEr;
      totalAll += total;

      rawRows.push([
        idx++,
        emp.full_name || "",
        wage,
        kesEe,
        kesEr,
        jhtEe,
        jhtEr,
        jpEe,
        jpEr,
        jkkEr,
        jkmEr,
        costEe,
        costEr,
        total,
      ]);
    }

    rawRows.push([
      "TOTAL",
      "",
      totalWage,
      totalKesEe,
      totalKesEr,
      totalJhtEe,
      totalJhtEr,
      totalJpEe,
      totalJpEr,
      totalJkkEr,
      totalJkmEr,
      totalCostEe,
      totalCostEr,
      totalAll,
    ]);
  } else if (reportType === "pph21_ebupot") {
    sheetName = "e-Bupot PPh 21";
    rawRows = [
      [
        "Masa Pajak",
        "Tahun Pajak",
        "Pembetulan",
        "NPWP/NIK",
        "Nama",
        "Kode Objek Pajak",
        "Penghasilan Bruto",
        "PPh 21 Dipotong",
      ],
    ];

    for (const item of items) {
      const emp = item.employees || {};
      const tax = resolveTax(emp);
      const idNumber = tax.npwp || tax.ktp || emp.employee_no || "";
      rawRows.push([
        String(periodMonth).padStart(2, "0"),
        periodYear,
        0,
        idNumber,
        emp.full_name || "",
        "21-100-01",
        Number(item.gross_pay),
        Number(item.pph21),
      ]);
    }
  } else if (reportType === "bpjs_sipp") {
    sheetName = "SIPP Upload Upah";
    rawRows = [["NIK", "KPJ", "Nama Karyawan", "Upah"]];

    for (const item of items) {
      const emp = item.employees || {};
      const tax = resolveTax(emp);
      const nik = tax.ktp || tax.npwp || "";
      const wage = Number(item.base_salary) + Number(item.allowances);
      rawRows.push([nik, "", emp.full_name || "", wage]);
    }
  } else {
    throw new Error(`Unsupported report type: ${reportType}`);
  }

  return {
    sheetName,
    rows: rawRows.map((row) => row.map(sanitizeSpreadsheetCell)),
  };
}
