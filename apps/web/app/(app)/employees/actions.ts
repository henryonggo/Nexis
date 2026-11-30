"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getActiveCompany } from "@/lib/company";
import { isAdminRole } from "@/lib/roles";
import { getNextEmployeeNumber } from "@/lib/employees";

const isoDateOpt = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Tanggal tidak valid")
  .optional()
  .or(z.literal(""));

const employeeSchema = z.object({
  fullName: z.string().min(2, "Nama karyawan minimal 2 karakter"),
  email: z.string().email("Email tidak valid").optional().or(z.literal("")),
  employeeNo: z.string().max(40).optional().or(z.literal("")),
  position: z.string().max(80).optional().or(z.literal("")),
  department: z.string().max(80).optional().or(z.literal("")),
  joinDate: isoDateOpt,
  effectiveFrom: isoDateOpt,
  baseSalary: z.coerce.number().int().min(0).default(0),
  dailyRate: z.coerce.number().int().min(0).default(0),
  employmentType: z.enum(["permanent", "contract", "intern", "daily"]).default("permanent"),
  phone: z.string().max(30).optional().or(z.literal("")),
  paymentMethod: z.enum(["cash", "bank"]).optional().or(z.literal("")),
  bankName: z.string().max(80).optional().or(z.literal("")),
  accountNo: z.string().max(40).optional().or(z.literal("")),
  accountName: z.string().max(120).optional().or(z.literal("")),
  payFrequency: z.enum(["monthly", "daily", "mixed"]).default("monthly"),
  ptkpStatus: z.enum(["TK/0", "TK/1", "TK/2", "TK/3", "K/0", "K/1", "K/2", "K/3"]).default("TK/0"),
  npwp: z.string().max(20).optional().or(z.literal("")),
  ktp: z.string().regex(/^\d{16}$/, "KTP harus 16 digit").optional().or(z.literal("")),
  customSchedule: z.string().optional().or(z.literal("")),
  workDays: z.array(z.coerce.number()).optional(),
  dailyCalcMode: z.string().optional().or(z.literal("")),
});

function firstOfCurrentMonthJakarta(): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
  return `${today.slice(0, 7)}-01`;
}

export type EmployeeState = { error?: string; success?: string; upgrade?: boolean };

export async function createEmployee(
  _prev: EmployeeState,
  formData: FormData,
): Promise<EmployeeState> {
  const workDaysRaw = formData.getAll("workDays");
  const parsed = employeeSchema.safeParse({
    fullName: formData.get("fullName"),
    email: formData.get("email") ?? "",
    employeeNo: formData.get("employeeNo") ?? "",
    position: formData.get("position") ?? "",
    department: formData.get("department") ?? "",
    joinDate: formData.get("joinDate") ?? "",
    effectiveFrom: formData.get("effectiveFrom") ?? "",
    baseSalary: formData.get("baseSalary") ?? 0,
    dailyRate: formData.get("dailyRate") ?? 0,
    employmentType: formData.get("employmentType") ?? "permanent",
    phone: formData.get("phone") ?? "",
    paymentMethod: formData.get("paymentMethod") ?? "",
    bankName: formData.get("bankName") ?? "",
    accountNo: formData.get("accountNo") ?? "",
    accountName: formData.get("accountName") ?? "",
    payFrequency: formData.get("payFrequency") ?? "monthly",
    ptkpStatus: formData.get("ptkpStatus") ?? "TK/0",
    npwp: formData.get("npwp") ?? "",
    ktp: formData.get("ktp") ?? "",
    customSchedule: formData.get("customSchedule") ?? "",
    workDays: workDaysRaw.length > 0 ? workDaysRaw.map(Number) : undefined,
    dailyCalcMode: formData.get("dailyCalcMode") ?? "",
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Data tidak valid" };
  }

  const supabase = createClient();
  const active = await getActiveCompany();
  if (!active) return { error: "Tidak ada perusahaan aktif." };
  if (!isAdminRole(active.role)) {
    return { error: "Hanya pemilik/admin yang dapat menambah karyawan." };
  }

  // Determine the employee number: use provided value or auto-compute fallback
  const employeeNo = parsed.data.employeeNo || null;

  const attemptInsert = async (empNo: string | null) => {
    return supabase
      .from("employees")
      .insert({
        company_id: active.id,
        full_name: parsed.data.fullName,
        email: parsed.data.email || null,
        employee_no: empNo,
        position: parsed.data.position || null,
        department: parsed.data.department || null,
        employment_type: parsed.data.employmentType,
        join_date: parsed.data.joinDate || null,
        phone: parsed.data.phone || null,
      })
      .select("id")
      .single();
  };

  let result = await attemptInsert(employeeNo);

  // If no employee number was provided and we hit a unique constraint,
  // compute the next number and retry once
  if (!employeeNo && result.error?.code === "23505") {
    const nextNo = await getNextEmployeeNumber(active.id);
    result = await attemptInsert(String(nextNo));
  }

  const { data: employee, error } = result;

  if (error) {
    if (error.message.includes("FREE_SEAT_LIMIT_REACHED")) {
      return {
        error:
          "Batas paket gratis tercapai (5 karyawan). Upgrade untuk menambah karyawan lagi.",
        upgrade: true,
      };
    }
    if (error.code === "23505") {
      return { error: "Nomor karyawan sudah digunakan." };
    }
    return { error: error.message };
  }

  if (employee) {
    const dailyCalcModeValue = parsed.data.dailyCalcMode === "manual" ? "manual" : "attendance";
    const workDaysValue =
      parsed.data.customSchedule && parsed.data.workDays ? parsed.data.workDays : null;
    const baseSalary =
      parsed.data.payFrequency === "daily" ? parsed.data.dailyRate : parsed.data.baseSalary;
    const effectiveFrom =
      parsed.data.effectiveFrom || parsed.data.joinDate || firstOfCurrentMonthJakarta();
    const paymentMethod =
      parsed.data.paymentMethod || (parsed.data.accountNo?.trim() ? "bank" : "cash");

    const { error: compErr } = await supabase.from("compensation").insert({
      company_id: active.id,
      employee_id: employee.id,
      base_salary: baseSalary,
      daily_rate: parsed.data.dailyRate,
      pay_frequency: parsed.data.payFrequency,
      payment_method: paymentMethod,
      effective_from: effectiveFrom,
      work_days: workDaysValue,
      daily_calc_mode: dailyCalcModeValue,
    });
    if (compErr) return { error: compErr.message };

    // Always seed tax_profile so the selected PTKP status is persisted even when
    // optional NPWP and KTP are left blank (+20% non-NPWP surcharge still applies).
    const { error: taxErr } = await supabase.from("tax_profile").insert({
      company_id: active.id,
      employee_id: employee.id,
      has_npwp: Boolean(parsed.data.npwp),
      npwp: parsed.data.npwp || null,
      ktp: parsed.data.ktp || null,
      ptkp_status: parsed.data.ptkpStatus,
    });
    if (taxErr) return { error: taxErr.message };

    // Seed the primary bank account when any bank field was provided at registration.
    if (parsed.data.bankName || parsed.data.accountNo || parsed.data.accountName) {
      const { error: bankErr } = await supabase.from("bank_accounts").insert({
        company_id: active.id,
        employee_id: employee.id,
        bank_name: parsed.data.bankName || null,
        account_no: parsed.data.accountNo?.trim() || null,
        account_name: parsed.data.accountName || null,
        is_primary: true,
      });
      if (bankErr) return { error: bankErr.message };
    }
  }

  revalidatePath("/employees");
  revalidatePath("/dashboard");
  revalidatePath("/payroll/new");
  return { success: "Karyawan ditambahkan." };
}
