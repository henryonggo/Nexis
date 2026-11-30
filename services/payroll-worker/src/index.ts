import express from "express";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { createClient } from "@supabase/supabase-js";
import PDFDocument from "pdfkit";
import { Writable } from "stream";
import XLSX from "xlsx";
import type { Database } from "@nexis/types";
import { periodEnd, periodStart } from "@nexis/payroll";
import { createWorkerAuthMiddleware } from "./auth";
import {
  asPayrollConfigSnapshot,
  buildWorkerBulkEarnings,
  computeWorkerEmployeeItem,
  inferRunType,
  resolveAnnualConfig,
  resolveWorkerPayrollConfig,
  type WorkerCompRow,
  type WorkerCustomEarningType,
} from "./compute";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../../apps/web/.env.local") });
dotenv.config({ path: path.resolve(__dirname, "../../../apps/web/.env.local") });
dotenv.config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "http://127.0.0.1:54321";
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const workerAuthToken = process.env.PAYROLL_WORKER_TOKEN?.trim() || "";

/** Liveness/readiness probe — responds even before checking job auth so Cloud Run can inspect health. */
app.get("/healthz", (_req, res) => {
  if (!supabaseServiceKey) {
    return res.status(503).json({ ok: false, error: "SUPABASE_SERVICE_ROLE_KEY is missing in env." });
  }
  return res.status(200).json({ ok: true });
});

if (!supabaseServiceKey) {
  console.error("CRITICAL: SUPABASE_SERVICE_ROLE_KEY is missing in env.");
  process.exit(1);
}

if (!workerAuthToken && process.env.NODE_ENV === "production") {
  console.warn(
    "[Worker] PAYROLL_WORKER_TOKEN is unset in production; ensure Cloud Run ingress is gated via IAM OIDC (--no-allow-unauthenticated).",
  );
}

const supabase = createClient<Database>(supabaseUrl, supabaseServiceKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});

const requireWorkerAuth = createWorkerAuthMiddleware(workerAuthToken);

function assertNoDbErrors(entries: readonly (readonly [string, { message: string } | null])[]): void {
  for (const [label, err] of entries) {
    if (err) throw new Error(`Failed loading ${label}: ${err.message}`);
  }
}

/** Convert timestamp to Asia/Jakarta YYYY-MM-DD date string */
function getJakartaDate(timestamptzStr: string | Date): string {
  const d = typeof timestamptzStr === "string" ? new Date(timestamptzStr) : timestamptzStr;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(d);
}

/** PDF generator streaming to Buffer */
function generatePayslipPdfBuffer(data: Record<string, any>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: "A4" });
    const chunks: Buffer[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    doc.pipe(stream);

    doc.fontSize(20).text("SLIP GAJI (PAYSLIP)", { align: "center" });
    doc.fontSize(10).text("Nexis HR & Payroll System", { align: "center" });
    doc.moveDown(2);

    doc.fontSize(11).font("Helvetica-Bold").text(`Perusahaan: ${data.companyName}`);
    doc.font("Helvetica").fontSize(10).text(`Nama Karyawan: ${data.employeeName}`);
    doc.text(`Bulan / Tahun: ${data.period}`);
    doc.text(`Status PTKP: ${data.ptkpStatus}`);
    doc.text(`NPWP: ${data.hasNpwp ? data.npwp : "Tidak Ada"}`);
    doc.text(`Tipe Run: ${String(data.runType).toUpperCase()}`);
    if (data.proration) {
      doc.text(
        `Prorata Karyawan Baru: ${data.proration.workedDays}/${data.proration.totalDays} hari kerja (mulai ${data.proration.hireDate})`,
      );
    }
    if (data.payCurrency && data.payCurrency !== "IDR") {
      doc.text(`Mata Uang Pembayaran (Pay Currency): ${data.payCurrency}`);
      doc.text(`Kurs (Exchange Rate): 1 ${data.payCurrency} = Rp ${data.payCurrencyExchangeRate.toLocaleString("id-ID")}`);
    }
    doc.moveDown(1.5);

    doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke();
    doc.moveDown(1);

    if (data.runType === "thr") {
      doc.fontSize(12).font("Helvetica-Bold").text("RINCIAN PEMBAYARAN", { underline: true });
      doc.font("Helvetica").fontSize(10);
      doc.text(`Masa Kerja: ${data.monthsWorked} bulan`);
      doc.text(`Tunjangan Hari Raya (THR): Rp ${data.grossPay.toLocaleString("id-ID")}`);
      doc.moveDown();
      doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke();
      doc.moveDown();
      doc.fontSize(14).font("Helvetica-Bold").text(`TAKE HOME PAY (NET): Rp ${data.netPay.toLocaleString("id-ID")}`);
      doc.font("Helvetica");
    } else {
      const formatForeign = (amountMinor: number, currency: string) => {
        const decs = ["JPY", "IDR"].includes(currency) ? 0 : 2;
        const val = amountMinor / Math.pow(10, decs);
        return `${currency} ${val.toLocaleString("en-US", { minimumFractionDigits: decs, maximumFractionDigits: decs })}`;
      };

      const appendFX = (idrAmount: number, fMinor: number, currency: string) => {
        if (!currency || currency === "IDR") return `Rp ${idrAmount.toLocaleString("id-ID")}`;
        return `Rp ${idrAmount.toLocaleString("id-ID")} (${formatForeign(fMinor, currency)})`;
      };

      const fxCurr = data.payCurrency || "IDR";

      doc.fontSize(12).font("Helvetica-Bold").text("PENGHASILAN (EARNINGS)", { underline: true });
      doc.font("Helvetica").fontSize(10);
      if (data.daysWorked !== null && data.daysWorked !== undefined) {
        doc.text(`Gaji Pokok (${data.daysWorked} hari kerja): ${appendFX(data.baseSalary, data.payCurrencyBaseSalary, fxCurr)}`);
      } else {
        doc.text(`Gaji Pokok: ${appendFX(data.baseSalary, data.payCurrencyBaseSalary, fxCurr)}`);
      }
      doc.text(`Tunjangan Tetap: ${appendFX(data.allowances, data.payCurrencyAllowances, fxCurr)}`);
      doc.text(`Lembur (Overtime): Rp ${data.overtimePay.toLocaleString("id-ID")}`);
      if (data.reimbursementTaxable && data.reimbursementTaxable > 0) {
        doc.text(`Reimbursement (Taxable): Rp ${data.reimbursementTaxable.toLocaleString("id-ID")}`);
      }
      doc.font("Helvetica-Bold").text(`Total Penghasilan Kotor (Gross): Rp ${data.grossPay.toLocaleString("id-ID")}`);
      doc.font("Helvetica").moveDown(1.5);

      doc.fontSize(12).font("Helvetica-Bold").text("POTONGAN (DEDUCTIONS)", { underline: true });
      doc.font("Helvetica").fontSize(10);
      doc.text(`BPJS Kesehatan (Karyawan): Rp ${data.bpjsKesEmployee.toLocaleString("id-ID")}`);
      doc.text(`BPJS Ketenagakerjaan JHT (Karyawan): Rp ${data.jhtEmployee.toLocaleString("id-ID")}`);
      doc.text(`BPJS Ketenagakerjaan JP (Karyawan): Rp ${data.jpEmployee.toLocaleString("id-ID")}`);
      doc.text(`PPh 21 (Pajak): Rp ${data.pph21.toLocaleString("id-ID")}`);
      if (data.loanDeduction && data.loanDeduction > 0) {
        doc.text(`Potongan Pinjaman (Loan): Rp ${data.loanDeduction.toLocaleString("id-ID")}`);
      }
      if (data.manualDeduction && data.manualDeduction > 0) {
        doc.text(`Potongan Lainnya / Absensi: Rp ${data.manualDeduction.toLocaleString("id-ID")}`);
      }
      doc.font("Helvetica-Bold").text(`Total Potongan: Rp ${data.totalDeductions.toLocaleString("id-ID")}`);
      doc.font("Helvetica").moveDown(1.5);

      doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke();
      doc.moveDown(1);

      if (data.nonTaxableEarnings && data.nonTaxableEarnings > 0) {
        doc.text(`Tunjangan Non-Pajak: Rp ${data.nonTaxableEarnings.toLocaleString("id-ID")}`);
      }
      if (data.reimbursementNonTaxable && data.reimbursementNonTaxable > 0) {
        doc.text(`Reimbursement (Non-taxable): Rp ${data.reimbursementNonTaxable.toLocaleString("id-ID")}`);
      }
      doc.fontSize(14).font("Helvetica-Bold").text(`TAKE HOME PAY (NET): ${appendFX(data.netPay, data.payCurrencyNetPay, fxCurr)}`);
      doc.font("Helvetica").moveDown(2);

      doc.fontSize(10).font("Helvetica-Bold").text("KONTRIBUSI PERUSAHAAN (INFORMASIONAL):", { underline: true });
      doc.font("Helvetica");
      doc.text(`BPJS Kesehatan (Perusahaan 4%): Rp ${data.bpjsKesEmployer.toLocaleString("id-ID")}`);
      doc.text(`BPJS JHT (Perusahaan 3.7%): Rp ${data.jhtEmployer.toLocaleString("id-ID")}`);
      doc.text(`BPJS JP (Perusahaan 2%): Rp ${data.jpEmployer.toLocaleString("id-ID")}`);
      doc.text(`BPJS JKK (Perusahaan): Rp ${data.jkkEmployer.toLocaleString("id-ID")}`);
      doc.text(`BPJS JKM (Perusahaan 0.30%): Rp ${data.jkmEmployer.toLocaleString("id-ID")}`);
    }

    doc.end();
    stream.on("finish", () => resolve(Buffer.concat(chunks)));
    stream.on("error", (err) => reject(err));
  });
}

/** Run Processing Endpoint */
app.post("/process", requireWorkerAuth, async (req, res) => {
  const { runId } = req.body;
  if (!runId || typeof runId !== "string") {
    return res.status(400).json({ error: "runId parameter is required." });
  }

  console.log(`[Worker] Received process request for run: ${runId}`);

  try {
    const { data: run, error: runError } = await supabase
      .from("payroll_runs")
      .update({ status: "processing" })
      .eq("id", runId)
      .in("status", ["queued", "draft", "processing"])
      .select("*, companies(name)")
      .single();

    if (runError || !run) {
      console.error(`[Worker] Failed to transition run ${runId}:`, runError?.message);
      return res.status(409).json({
        error: "Run not found or already completed/cancelled. Possible concurrent run processing.",
      });
    }

    const companyName = (run.companies as any)?.name || "Nexis Tenant";
    const year = run.period_year;
    const month = run.period_month;
    const configSnapshot = asPayrollConfigSnapshot(run.config_snapshot);
    const inferredRunType = inferRunType(configSnapshot, run);

    console.log(`[Worker] Processing ${inferredRunType} payroll run for ${companyName} (${month}/${year})`);

    const startDateStr = periodStart(year, month);
    const endDateStr = periodEnd(year, month);

    // Load all dependent tables AND verify zero PostgREST errors so transient
    // DB failures never silently complete a run with Rp 0.
    const [
      settingsRes,
      employeesRes,
      compsRes,
      taxesRes,
      overtimeRes,
      holidaysRes,
      bpjsRes,
      terRes,
      ptkpRes,
      bracketsRes,
      claimsRes,
      loansRes,
      currenciesRes,
      fxRes,
      attendanceRes,
      manualDaysRes,
      earnTypesRes,
      earnGroupItemsRes,
      earnGroupAssignRes,
      empEarningsRes,
      manualDeductRes,
    ] = await Promise.all([
      supabase.from("company_settings").select("*").eq("company_id", run.company_id).maybeSingle(),
      supabase.from("employees").select("*").eq("company_id", run.company_id).eq("status", "active").order("full_name", { ascending: true }),
      supabase.from("compensation").select("*").eq("company_id", run.company_id),
      supabase.from("tax_profile").select("*").eq("company_id", run.company_id),
      supabase.from("overtime_entries").select("*").eq("company_id", run.company_id).eq("is_approved", true).gte("date", startDateStr).lte("date", endDateStr),
      supabase.from("holidays").select("date").gte("date", startDateStr).lte("date", endDateStr),
      supabase.from("bpjs_config").select("*"),
      supabase.from("ter_rates").select("*"),
      supabase.from("ptkp_rates").select("*"),
      supabase.from("tax_brackets").select("*"),
      supabase.from("reimbursement_claims").select("*, claim_types(taxable)").eq("company_id", run.company_id).eq("status", "approved").is("payroll_run_id", null),
      supabase.from("loan_installments").select("*").eq("company_id", run.company_id).eq("status", "scheduled").eq("due_year", run.period_year).eq("due_month", run.period_month),
      supabase.from("currencies").select("*"),
      supabase.from("exchange_rates").select("*"),
      supabase.from("attendance_records").select("employee_id, event_at").eq("company_id", run.company_id).gte("event_at", `${startDateStr}T00:00:00Z`).lte("event_at", `${endDateStr}T23:59:59Z`),
      supabase.from("payroll_run_manual_days").select("employee_id, days_worked").eq("payroll_run_id", runId),
      supabase.from("custom_earning_types").select("id, name, calc, amount, rate_bps, base, taxable, active").eq("company_id", run.company_id),
      supabase.from("earning_group_items").select("group_id, custom_type_id").eq("company_id", run.company_id),
      supabase.from("employee_earning_group").select("employee_id, group_id").eq("company_id", run.company_id),
      supabase.from("employee_earning").select("employee_id, custom_type_id, amount_override, enabled").eq("company_id", run.company_id),
      supabase.from("employee_manual_deduction").select("employee_id, amount, date").eq("company_id", run.company_id).gte("date", startDateStr).lte("date", endDateStr),
    ]);

    assertNoDbErrors([
      ["company_settings", settingsRes.error],
      ["employees", employeesRes.error],
      ["compensation", compsRes.error],
      ["tax_profile", taxesRes.error],
      ["overtime_entries", overtimeRes.error],
      ["holidays", holidaysRes.error],
      ["bpjs_config", bpjsRes.error],
      ["ter_rates", terRes.error],
      ["ptkp_rates", ptkpRes.error],
      ["tax_brackets", bracketsRes.error],
      ["reimbursement_claims", claimsRes.error],
      ["loan_installments", loansRes.error],
      ["currencies", currenciesRes.error],
      ["exchange_rates", fxRes.error],
      ["attendance_records", attendanceRes.error],
      ["payroll_run_manual_days", manualDaysRes.error],
      ["custom_earning_types", earnTypesRes.error],
      ["earning_group_items", earnGroupItemsRes.error],
      ["employee_earning_group", earnGroupAssignRes.error],
      ["employee_earning", empEarningsRes.error],
      ["employee_manual_deduction", manualDeductRes.error],
    ]);

    const settings = settingsRes.data;
    const employees = employeesRes.data ?? [];

    if (employees.length === 0) {
      throw new Error(`No active employees found for company ${run.company_id}; refusing to complete an empty payroll run.`);
    }

    const claimsByEmployee = new Map<string, { taxableAmount: number; nonTaxableAmount: number; claimIds: string[] }>();
    for (const claim of claimsRes.data || []) {
      const empId = claim.employee_id;
      const current = claimsByEmployee.get(empId) || { taxableAmount: 0, nonTaxableAmount: 0, claimIds: [] };
      const isTaxable = (claim.claim_types as any)?.taxable ?? false;
      const amount = Number(claim.amount);
      if (isTaxable) current.taxableAmount += amount;
      else current.nonTaxableAmount += amount;
      current.claimIds.push(claim.id);
      claimsByEmployee.set(empId, current);
    }

    const loansByEmployee = new Map<string, { amount: number; installmentIds: string[] }>();
    for (const inst of loansRes.data || []) {
      const empId = inst.employee_id;
      const current = loansByEmployee.get(empId) || { amount: 0, installmentIds: [] };
      current.amount += Number(inst.amount);
      current.installmentIds.push(inst.id);
      loansByEmployee.set(empId, current);
    }

    const manualDeductByEmployee = new Map<string, number>();
    for (const row of manualDeductRes.data || []) {
      manualDeductByEmployee.set(
        row.employee_id,
        (manualDeductByEmployee.get(row.employee_id) ?? 0) + Number(row.amount),
      );
    }

    const attendanceByEmployee = new Map<string, Set<string>>();
    for (const record of attendanceRes.data || []) {
      if (record.employee_id && record.event_at) {
        const dateStr = getJakartaDate(record.event_at);
        const dates = attendanceByEmployee.get(record.employee_id) || new Set<string>();
        dates.add(dateStr);
        attendanceByEmployee.set(record.employee_id, dates);
      }
    }

    const manualDaysByEmployee = new Map<string, number>();
    for (const row of manualDaysRes.data || []) {
      if (row.employee_id != null) {
        manualDaysByEmployee.set(row.employee_id, Number(row.days_worked));
      }
    }

    const config = resolveWorkerPayrollConfig(
      configSnapshot,
      bpjsRes.data || [],
      terRes.data || [],
      startDateStr,
    );
    const annualConfig =
      month === 12 && inferredRunType !== "thr"
        ? resolveAnnualConfig(ptkpRes.data || [], bracketsRes.data || [], startDateStr)
        : undefined;
    const holidayDates = new Set((holidaysRes.data || []).map((h) => h.date));

    const compsByEmpId = new Map<string, WorkerCompRow[]>();
    for (const comp of compsRes.data || []) {
      const list = compsByEmpId.get(comp.employee_id) || [];
      list.push(comp as WorkerCompRow);
      compsByEmpId.set(comp.employee_id, list);
    }

    const taxByEmployee = new Map((taxesRes.data || []).map((t) => [t.employee_id, t] as const));
    const otByEmployee = new Map<string, { date: string; durationMinutes: number }[]>();
    for (const o of overtimeRes.data || []) {
      const list = otByEmployee.get(o.employee_id) || [];
      list.push({ date: o.date, durationMinutes: Number(o.duration_minutes) });
      otByEmployee.set(o.employee_id, list);
    }

    const bulkEarnings = buildWorkerBulkEarnings({
      types: (earnTypesRes.data || []) as WorkerCustomEarningType[],
      groupItems: earnGroupItemsRes.data || [],
      assignments: earnGroupAssignRes.data || [],
      manualRows: empEarningsRes.data || [],
    });

    const workweekDays = settings?.workweek_days ?? 5;

    const ytdMap = new Map<string, { annualGross: number; annualPensionJht: number; ytdPph21Withheld: number }>();
    if (month === 12 && inferredRunType !== "thr") {
      const { data: ytdItems, error: ytdErr } = await supabase
        .from("payroll_items")
        .select(`
          employee_id,
          gross_pay,
          jht_employee,
          jp_employee,
          pph21,
          payroll_runs!inner (
            period_year,
            period_month,
            status
          )
        `)
        .eq("company_id", run.company_id)
        .eq("payroll_runs.period_year", year)
        .lte("payroll_runs.period_month", 11)
        .in("payroll_runs.status", ["completed", "paid"]);
      if (ytdErr) throw new Error(`Failed loading December YTD items: ${ytdErr.message}`);

      for (const item of ytdItems || []) {
        const empId = item.employee_id;
        const current = ytdMap.get(empId) || { annualGross: 0, annualPensionJht: 0, ytdPph21Withheld: 0 };
        ytdMap.set(empId, {
          annualGross: current.annualGross + Number(item.gross_pay),
          annualPensionJht: current.annualPensionJht + Number(item.jht_employee) + Number(item.jp_employee),
          ytdPph21Withheld: current.ytdPph21Withheld + Number(item.pph21),
        });
      }
    }

    const { error: clearErr } = await supabase.from("payroll_items").delete().eq("payroll_run_id", runId);
    if (clearErr) throw new Error(`Failed clearing prior payroll_items: ${clearErr.message}`);

    const processedResults: {
      gross: number;
      netPay: number;
      pph21: number;
      bpjsEmployee: number;
      bpjsEmployer: number;
    }[] = [];
    const payslipFailures: string[] = [];

    for (const emp of employees) {
      const empClaims = claimsByEmployee.get(emp.id) || { taxableAmount: 0, nonTaxableAmount: 0, claimIds: [] };
      const empLoans = loansByEmployee.get(emp.id) || { amount: 0, installmentIds: [] };
      const tax = taxByEmployee.get(emp.id);

      const itemResult = computeWorkerEmployeeItem({
        employee: emp,
        empComps: compsByEmpId.get(emp.id) || [],
        tax,
        year,
        month,
        runType: inferredRunType,
        jkkRiskClassRaw: settings?.jkk_risk_class,
        workweekDays,
        companyWorkDaysRaw: settings?.work_days,
        config,
        annualConfig,
        ytd: ytdMap.get(emp.id),
        overtimeEntries: otByEmployee.get(emp.id) || [],
        holidayDates,
        attendedDatesCount: attendanceByEmployee.get(emp.id)?.size ?? 0,
        manualDaysWorked: manualDaysByEmployee.get(emp.id),
        bulkEarnings,
        claims: { taxableAmount: empClaims.taxableAmount, nonTaxableAmount: empClaims.nonTaxableAmount },
        loanDeduction: empLoans.amount,
        manualDeduction: manualDeductByEmployee.get(emp.id) ?? 0,
        currencies: currenciesRes.data || [],
        exchangeRates: fxRes.data || [],
      });

      const { data: item, error: itemErr } = await supabase
        .from("payroll_items")
        .insert({
          company_id: run.company_id,
          payroll_run_id: runId,
          employee_id: emp.id,
          currency: itemResult.payCurrency,
          gross_pay: itemResult.gross,
          base_salary: itemResult.baseSalary,
          allowances: itemResult.allowances,
          overtime_pay: itemResult.overtimePay,
          bpjs_kes_employee: itemResult.bpjsKesEmployee,
          bpjs_kes_employer: itemResult.bpjsKesEmployer,
          jht_employee: itemResult.jhtEmployee,
          jht_employer: itemResult.jhtEmployer,
          jp_employee: itemResult.jpEmployee,
          jp_employer: itemResult.jpEmployer,
          jkk_employer: itemResult.jkkEmployer,
          jkm_employer: itemResult.jkmEmployer,
          pph21: itemResult.pph21,
          ter_category: itemResult.terCategory,
          ter_rate_bps: itemResult.terRateBps,
          net_pay: itemResult.netPay,
          loan_deduction: itemResult.loanDeduction,
          days_worked: itemResult.daysWorked,
          breakdown: itemResult as unknown as Database["public"]["Tables"]["payroll_items"]["Insert"]["breakdown"],
        })
        .select("id")
        .single();

      if (itemErr || !item) {
        throw new Error(`Failed to write payroll_item for ${emp.full_name}: ${itemErr?.message}`);
      }

      processedResults.push({
        gross: itemResult.gross,
        netPay: itemResult.netPay,
        pph21: itemResult.pph21,
        bpjsEmployee: itemResult.bpjsKesEmployee + itemResult.jhtEmployee + itemResult.jpEmployee,
        bpjsEmployer:
          itemResult.bpjsKesEmployer +
          itemResult.jhtEmployer +
          itemResult.jpEmployer +
          itemResult.jkkEmployer +
          itemResult.jkmEmployer,
      });

      // Payslip PDF generation remains best-effort (regenerable from payroll_items).
      try {
        const pdfData = {
          companyName,
          employeeName: emp.full_name,
          period: `${month}/${year}`,
          ptkpStatus: tax?.ptkp_status ?? "TK/0",
          hasNpwp: tax?.has_npwp ?? false,
          npwp: tax?.npwp || "",
          runType: inferredRunType,
          monthsWorked: itemResult.monthsWorked || 0,
          daysWorked: itemResult.daysWorked,
          proration: itemResult.proration,
          baseSalary: itemResult.baseSalary,
          allowances: itemResult.allowances,
          overtimePay: itemResult.overtimePay,
          reimbursementTaxable: itemResult.variableEarnings || 0,
          reimbursementNonTaxable: itemResult.reimbursementNonTaxable || 0,
          nonTaxableEarnings: itemResult.nonTaxableEarnings || 0,
          grossPay: itemResult.gross,
          bpjsKesEmployee: itemResult.bpjsKesEmployee,
          jhtEmployee: itemResult.jhtEmployee,
          jpEmployee: itemResult.jpEmployee,
          pph21: itemResult.pph21,
          loanDeduction: itemResult.loanDeduction || 0,
          manualDeduction: itemResult.manualDeduction || 0,
          totalDeductions:
            itemResult.bpjsKesEmployee +
            itemResult.jhtEmployee +
            itemResult.jpEmployee +
            itemResult.pph21 +
            (itemResult.loanDeduction || 0) +
            (itemResult.manualDeduction || 0),
          netPay: itemResult.netPay,
          bpjsKesEmployer: itemResult.bpjsKesEmployer,
          jhtEmployer: itemResult.jhtEmployer,
          jpEmployer: itemResult.jpEmployer,
          jkkEmployer: itemResult.jkkEmployer,
          jkmEmployer: itemResult.jkmEmployer,
          payCurrency: itemResult.payCurrency,
          payCurrencyExchangeRate: itemResult.payCurrencyExchangeRate,
          payCurrencyBaseSalary: itemResult.payCurrencyBaseSalary,
          payCurrencyAllowances: itemResult.payCurrencyAllowances,
          payCurrencyNetPay: itemResult.payCurrencyNetPay,
        };

        const pdfBuffer = await generatePayslipPdfBuffer(pdfData);
        const pdfPath = `${run.company_id}/${emp.id}/${runId}_${item.id}.pdf`;
        const { error: uploadError } = await supabase.storage
          .from("payslips")
          .upload(pdfPath, pdfBuffer, { contentType: "application/pdf", upsert: true });

        if (uploadError) {
          throw new Error(`Storage upload failed for ${emp.full_name}: ${uploadError.message}`);
        }

        const { error: slipErr } = await supabase.from("payslips").insert({
          company_id: run.company_id,
          payroll_item_id: item.id,
          employee_id: emp.id,
          pdf_path: pdfPath,
        });

        if (slipErr) {
          throw new Error(`Payslip row insert failed for ${emp.full_name}: ${slipErr.message}`);
        }
      } catch (pdfErr) {
        console.error(
          `[Worker] Payslip PDF failed for ${emp.full_name} (item kept):`,
          pdfErr instanceof Error ? pdfErr.message : pdfErr,
        );
        payslipFailures.push(emp.full_name);
      }
    }

    const totalGross = processedResults.reduce((sum, r) => sum + r.gross, 0);
    const totalNet = processedResults.reduce((sum, r) => sum + r.netPay, 0);
    const totalPph21 = processedResults.reduce((sum, r) => sum + r.pph21, 0);
    const totalBpjsEmployee = processedResults.reduce((sum, r) => sum + r.bpjsEmployee, 0);
    const totalBpjsEmployer = processedResults.reduce((sum, r) => sum + r.bpjsEmployer, 0);

    const { error: runUpdateError } = await supabase
      .from("payroll_runs")
      .update({
        status: "completed",
        total_gross: totalGross,
        total_net: totalNet,
        total_pph21: totalPph21,
        total_bpjs_employee: totalBpjsEmployee,
        total_bpjs_employer: totalBpjsEmployer,
        completed_at: new Date().toISOString(),
      })
      .eq("id", runId);

    if (runUpdateError) {
      throw new Error(`Failed to finalize payroll run totals: ${runUpdateError.message}`);
    }

    const allProcessedClaimIds: string[] = [];
    for (const emp of employees) {
      const empClaims = claimsByEmployee.get(emp.id);
      if (empClaims && empClaims.claimIds.length > 0) {
        allProcessedClaimIds.push(...empClaims.claimIds);
      }
    }

    if (allProcessedClaimIds.length > 0) {
      const { error: claimsUpdateError } = await supabase
        .from("reimbursement_claims")
        .update({ status: "paid", payroll_run_id: runId })
        .in("id", allProcessedClaimIds);
      if (claimsUpdateError) {
        throw new Error(`Failed to update processed reimbursement claims: ${claimsUpdateError.message}`);
      }
    }

    const allProcessedInstallmentIds: string[] = [];
    for (const emp of employees) {
      const empLoans = loansByEmployee.get(emp.id);
      if (empLoans && empLoans.installmentIds.length > 0) {
        allProcessedInstallmentIds.push(...empLoans.installmentIds);
      }
    }

    if (allProcessedInstallmentIds.length > 0) {
      const { error: installmentsUpdateError } = await supabase
        .from("loan_installments")
        .update({ status: "deducted", payroll_run_id: runId, paid_at: new Date().toISOString() })
        .in("id", allProcessedInstallmentIds);
      if (installmentsUpdateError) {
        throw new Error(`Failed to update processed loan installments: ${installmentsUpdateError.message}`);
      }
    }

    console.log(`[Worker] Successfully completed run: ${runId}`);
    return res.status(200).json({
      success: true,
      message: "Payroll processed successfully.",
      itemFailures: [],
      payslipFailures,
    });
  } catch (error: any) {
    console.error(`[Worker] Error processing run ${runId}:`, error);
    await supabase.from("payroll_runs").update({ status: "failed" }).eq("id", runId);
    return res.status(500).json({ error: error.message || "Unknown error occurred during processing." });
  }
});

/** Process Report Job Endpoint */
app.post("/process-report", requireWorkerAuth, async (req, res) => {
  const { jobId } = req.body;
  if (!jobId || typeof jobId !== "string") {
    return res.status(400).json({ error: "jobId parameter is required." });
  }

  console.log(`[Worker] Received report process request for job: ${jobId}`);

  try {
    const { data: job, error: jobError } = await supabase
      .from("report_jobs")
      .update({ status: "processing" })
      .eq("id", jobId)
      .in("status", ["pending", "processing"])
      .select("*")
      .single();

    if (jobError || !job) {
      console.error(`[Worker] Failed to transition job ${jobId}:`, jobError?.message);
      return res.status(409).json({
        error: "Job not found or not in pending/processing state.",
      });
    }

    const { company_id: companyId, report_type: reportType, parameters } = job;
    const params = (parameters || {}) as Record<string, any>;
    const payrollRunId = params.payrollRunId || params.payroll_run_id;

    if (!payrollRunId) {
      throw new Error("Missing required parameter: payrollRunId");
    }

    const [
      { data: company, error: companyErr },
      { data: run, error: runErr },
      { data: items, error: itemsErr },
    ] = await Promise.all([
      supabase.from("companies").select("name").eq("id", companyId).single(),
      supabase.from("payroll_runs").select("*").eq("id", payrollRunId).eq("company_id", companyId).single(),
      supabase
        .from("payroll_items")
        .select("*, employees(*, tax_profile(*))")
        .eq("payroll_run_id", payrollRunId)
        .eq("company_id", companyId),
    ]);

    if (companyErr) throw companyErr;
    if (runErr) throw runErr;
    if (itemsErr) throw itemsErr;

    if (!run) throw new Error(`Payroll run ${payrollRunId} not found for company ${companyId}.`);
    if (!items || items.length === 0) throw new Error(`No payroll items found for run ${payrollRunId}.`);

    const companyName = company?.name || "Nexis Tenant";
    const runPeriod = `${run.period_month}/${run.period_year}`;

    const wb = XLSX.utils.book_new();
    let sheetName = "Report";
    let wsData: any[][] = [];

    const resolveTax = (emp: any) =>
      (Array.isArray(emp?.tax_profile) ? emp.tax_profile[0] : emp?.tax_profile) || {};

    if (reportType === "payroll_summary") {
      sheetName = "Payroll Summary";
      wsData = [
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
      let totalBase = 0, totalAllow = 0, totalOt = 0, totalTaxReim = 0, totalNonTaxAdd = 0;
      let totalGross = 0, totalBpjsKes = 0, totalJht = 0, totalJp = 0, totalPph = 0, totalOtherDed = 0, totalDeduct = 0, totalNet = 0;

      for (const item of items) {
        const emp = (item.employees as any) || {};
        const breakdown = (item.breakdown as any) || {};
        const base = Number(item.base_salary);
        const allow = Number(item.allowances);
        const ot = Number(item.overtime_pay);
        const taxReim = Number(breakdown.variableEarnings || 0);
        const nonTaxAdd = Number(breakdown.reimbursementNonTaxable || 0) + Number(breakdown.nonTaxableEarnings || 0);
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

        wsData.push([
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

      wsData.push([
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
      wsData = [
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
      let totalKesEe = 0, totalKesEr = 0;
      let totalJhtEe = 0, totalJhtEr = 0;
      let totalJpEe = 0, totalJpEr = 0;
      let totalJkkEr = 0, totalJkmEr = 0;
      let totalCostEe = 0, totalCostEr = 0, totalAll = 0;

      for (const item of items) {
        const emp = (item.employees as any) || {};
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

        wsData.push([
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

      wsData.push([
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
      wsData = [
        ["Masa Pajak", "Tahun Pajak", "Pembetulan", "NPWP/NIK", "Nama", "Kode Objek Pajak", "Penghasilan Bruto", "PPh 21 Dipotong"],
      ];

      for (const item of items) {
        const emp = (item.employees as any) || {};
        const tax = resolveTax(emp);
        const idNumber = tax.npwp || tax.ktp || emp.employee_no || "";
        wsData.push([
          String(run.period_month).padStart(2, "0"),
          run.period_year,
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
      wsData = [
        ["NIK", "KPJ", "Nama Karyawan", "Upah"],
      ];

      for (const item of items) {
        const emp = (item.employees as any) || {};
        const empTax = resolveTax(emp);
        const nik = empTax.ktp || empTax.npwp || "";
        const wage = Number(item.base_salary) + Number(item.allowances);
        wsData.push([nik, "", emp.full_name || "", wage]);
      }
    } else {
      throw new Error(`Unsupported report type: ${reportType}`);
    }

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    const excelBuffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const outputPath = `${companyId}/reports/${jobId}_${reportType}.xlsx`;

    const { error: uploadError } = await supabase.storage
      .from("reports")
      .upload(outputPath, excelBuffer, {
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        upsert: true,
      });

    if (uploadError) throw new Error(`Storage upload failed: ${uploadError.message}`);

    const { error: updateError } = await supabase
      .from("report_jobs")
      .update({
        status: "completed",
        output_path: outputPath,
        completed_at: new Date().toISOString(),
      })
      .eq("id", jobId);

    if (updateError) throw new Error(`Failed to finalize report job status: ${updateError.message}`);

    console.log(`[Worker] Successfully completed report job: ${jobId}`);
    return res.status(200).json({ success: true, message: "Report processed successfully." });
  } catch (error: any) {
    console.error(`[Worker] Error processing report job ${jobId}:`, error);
    await supabase
      .from("report_jobs")
      .update({
        status: "failed",
        error_message: error.message || "Unknown error occurred.",
        completed_at: new Date().toISOString(),
      })
      .eq("id", jobId);

    return res.status(500).json({ error: error.message || "Unknown error occurred during report processing." });
  }
});

/**
 * Scheduled maintenance endpoint for GCP Cloud Scheduler (hourly):
 * Flips expired pending/approved rows in `approval_requests` to `expired`
 * via the `expire_stale_approval_requests()` RPC (migration 20260720143000).
 */
app.post("/maintenance/expire-approvals", requireWorkerAuth, async (_req, res) => {
  try {
    const { data, error } = await supabase.rpc("expire_stale_approval_requests");
    if (error) {
      console.error("[Worker] Failed expiring stale approval requests:", error.message);
      return res.status(500).json({ error: error.message });
    }
    const expiredCount = typeof data === "number" ? data : 0;
    console.log(`[Worker] Approval expiry sweep completed: ${expiredCount} expired.`);
    return res.status(200).json({ success: true, expiredCount });
  } catch (error: any) {
    console.error("[Worker] Unexpected error in approval expiry sweep:", error);
    return res.status(500).json({ error: error?.message || "Unknown error occurred during approval sweep." });
  }
});

app.listen(PORT, () => {
  console.log(`[Worker] Payroll worker server listening on port ${PORT}`);
});
