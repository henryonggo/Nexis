"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getActiveCompany } from "@/lib/company";
import { isAdminRole } from "@/lib/roles";
import {
  isStatutoryCode,
  resolveEmployeeDeductions,
  statutoryEnrollment,
} from "@/lib/deductions";
import { normalizeWorkDays } from "@/lib/work-schedule";

const isoDateOpt = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Tanggal tidak valid")
  .optional()
  .or(z.literal(""));

const updateSchema = z.object({
  id: z.string().uuid(),
  fullName: z.string().min(2, "Nama minimal 2 karakter"),
  email: z.string().email().optional().or(z.literal("")),
  employeeNo: z.string().max(40).optional().or(z.literal("")),
  position: z.string().max(80).optional().or(z.literal("")),
  department: z.string().max(80).optional().or(z.literal("")),
  joinDate: isoDateOpt,
  effectiveFrom: isoDateOpt,
  status: z.enum(["active", "probation", "inactive", "terminated"]),
  employmentType: z.enum(["permanent", "contract", "intern", "daily"]),
  baseSalary: z.coerce.number().int().min(0).default(0),
  // Daily rate for daily / mixed pay; the second box of the "mixed" salary model.
  dailyRate: z.coerce.number().int().min(0).default(0),
  paymentMethod: z.enum(["cash", "bank"]).default("cash"),
  payFrequency: z.enum(["monthly", "daily", "mixed"]).default("monthly"),
  dailyCalcMode: z.string().optional().or(z.literal("")),
  ptkpStatus: z.enum(["TK/0", "TK/1", "TK/2", "TK/3", "K/0", "K/1", "K/2", "K/3"]),
  npwp: z.string().max(30).optional().or(z.literal("")),
  ktp: z.string().regex(/^\d{16}$/, "KTP harus 16 digit").optional().or(z.literal("")),
  managerId: z.string().uuid().optional().or(z.literal("")),
  phone: z.string().max(30).optional().or(z.literal("")),
  bankName: z.string().max(80).optional().or(z.literal("")),
  accountNo: z.string().max(40).optional().or(z.literal("")),
  accountName: z.string().max(120).optional().or(z.literal("")),
});

export type EditState = { error?: string; success?: string };

export async function updateEmployee(_prev: EditState, formData: FormData): Promise<EditState> {
  const parsed = updateSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Data tidak valid" };
  }
  const d = parsed.data;

  const supabase = createClient();
  const active = await getActiveCompany();
  if (!active) return { error: "Tidak ada perusahaan aktif." };
  if (!isAdminRole(active.role)) {
    return { error: "Hanya pemilik/admin yang dapat mengubah karyawan." };
  }

  const { error: empErr } = await supabase
    .from("employees")
    .update({
      full_name: d.fullName,
      email: d.email || null,
      employee_no: d.employeeNo || null,
      position: d.position || null,
      department: d.department || null,
      join_date: d.joinDate || null,
      status: d.status,
      employment_type: d.employmentType,
      phone: d.phone || null,
      // Self can't be its own manager; empty → no manager (unscopes from any team).
      manager_id: d.managerId && d.managerId !== d.id ? d.managerId : null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", d.id)
    .eq("company_id", active.id);

  if (empErr) {
    if (empErr.code === "23505") return { error: "Nomor karyawan sudah digunakan." };
    return { error: empErr.message };
  }

  // Upsert the primary bank account (admin write policy covers this).
  const { data: bank } = await supabase
    .from("bank_accounts")
    .select("id")
    .eq("employee_id", d.id)
    .eq("is_primary", true)
    .maybeSingle();

  const bankRow = {
    bank_name: d.bankName || null,
    account_no: d.accountNo?.trim() || null,
    account_name: d.accountName || null,
  };
  if (bank) {
    const { error: bankErr } = await supabase.from("bank_accounts").update(bankRow).eq("id", bank.id);
    if (bankErr) return { error: bankErr.message };
  } else if (d.bankName || d.accountNo || d.accountName) {
    const { error: bankErr } = await supabase
      .from("bank_accounts")
      .insert({ ...bankRow, company_id: active.id, employee_id: d.id, is_primary: true });
    if (bankErr) return { error: bankErr.message };
  }

  // Upsert compensation (latest base salary).
  const { data: comp } = await supabase
    .from("compensation")
    .select("id")
    .eq("employee_id", d.id)
    .order("effective_from", { ascending: false })
    .limit(1)
    .maybeSingle();

  // Per-employee weekly schedule: when "custom schedule" is on, store the checked
  // ISO weekdays; otherwise null = follow the company default schedule.
  const workDaysOverride =
    formData.get("customSchedule") === "on"
      ? normalizeWorkDays(formData.getAll("workDays").map((v) => Number(v)))
      : null;
  const baseSalary = d.payFrequency === "daily" ? d.dailyRate : d.baseSalary;
  const dailyCalcModeValue = d.dailyCalcMode === "manual" ? "manual" : "attendance";
  const compPayload = {
    base_salary: baseSalary,
    daily_rate: d.dailyRate,
    work_days: workDaysOverride,
    payment_method: d.paymentMethod,
    pay_frequency: d.payFrequency,
    ...(d.payFrequency !== "monthly" ? { daily_calc_mode: dailyCalcModeValue } : {}),
    ...(d.effectiveFrom ? { effective_from: d.effectiveFrom } : {}),
  };
  if (comp) {
    const { error: compErr } = await supabase.from("compensation").update(compPayload).eq("id", comp.id);
    if (compErr) return { error: compErr.message };
  } else {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    const { error: compErr } = await supabase.from("compensation").insert({
      company_id: active.id,
      employee_id: d.id,
      effective_from: d.effectiveFrom || d.joinDate || `${today.slice(0, 7)}-01`,
      ...compPayload,
    });
    if (compErr) return { error: compErr.message };
  }

  // Upsert tax profile (preserving/updating KTP alongside PTKP and NPWP).
  const { error: taxErr } = await supabase.from("tax_profile").upsert(
    {
      employee_id: d.id,
      company_id: active.id,
      ptkp_status: d.ptkpStatus,
      npwp: d.npwp || null,
      ktp: d.ktp || null,
      has_npwp: Boolean(d.npwp),
    },
    { onConflict: "employee_id" },
  );
  if (taxErr) return { error: taxErr.message };

  revalidatePath(`/employees/${d.id}`);
  revalidatePath("/employees");
  revalidatePath("/dashboard");
  revalidatePath("/payroll/new");
  return { success: "Perubahan disimpan." };
}

/**
 * Save which deductions apply to one employee: either assign them to a reusable
 * group template, or pick deductions manually. The resolved statutory set is then
 * mirrored onto the existing `compensation` enrollment booleans so the current
 * payroll worker honors the selection immediately.
 */
export async function updateEmployeeDeductions(
  _prev: EditState,
  formData: FormData,
): Promise<EditState> {
  const employeeId = String(formData.get("employeeId") ?? "");
  if (!employeeId) return { error: "Data tidak valid" };

  const active = await getActiveCompany();
  if (!active) return { error: "Tidak ada perusahaan aktif." };
  if (!isAdminRole(active.role)) {
    return { error: "Hanya pemilik/admin yang dapat mengubah potongan gaji." };
  }

  const supabase = createClient();
  const db = supabase;
  const mode = formData.get("mode") === "group" ? "group" : "manual";

  if (mode === "group") {
    const groupId = String(formData.get("groupId") ?? "");
    if (!groupId) return { error: "Pilih grup potongan." };
    // Group assignment is the source of truth → clear any manual selections.
    await db.from("employee_deduction").delete().eq("company_id", active.id).eq("employee_id", employeeId);
    const { error } = await db
      .from("employee_deduction_group")
      .upsert({ company_id: active.id, employee_id: employeeId, group_id: groupId }, { onConflict: "employee_id" });
    if (error) return { error: error.message };
  } else {
    // Manual → clear any group assignment, then replace the per-employee rows.
    await db.from("employee_deduction_group").delete().eq("company_id", active.id).eq("employee_id", employeeId);
    await db.from("employee_deduction").delete().eq("company_id", active.id).eq("employee_id", employeeId);

    const statutory = formData.getAll("statutory").map(String).filter(isStatutoryCode);
    const customIds = formData.getAll("custom").map(String).filter(Boolean);
    const rows = [
      ...statutory.map((code) => ({
        company_id: active.id,
        employee_id: employeeId,
        statutory_code: code,
        custom_type_id: null,
        enabled: true,
      })),
      ...customIds.map((id) => ({
        company_id: active.id,
        employee_id: employeeId,
        statutory_code: null,
        custom_type_id: id,
        enabled: true,
      })),
    ];
    if (rows.length > 0) {
      const { error } = await db.from("employee_deduction").insert(rows);
      if (error) return { error: error.message };
    }
  }

  // Mirror the resolved statutory set onto the compensation enrollment booleans
  // the worker already reads, so the statutory half takes effect immediately.
  const resolved = await resolveEmployeeDeductions(supabase, active.id, employeeId);
  const enr = statutoryEnrollment(resolved);
  const { data: comp } = await supabase
    .from("compensation")
    .select("id")
    .eq("employee_id", employeeId)
    .order("effective_from", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (comp) {
    await supabase
      .from("compensation")
      .update({
        bpjs_kes_enrolled: enr.bpjs_kes_enrolled,
        bpjs_tk_enrolled: enr.jht_enrolled || enr.jp_enrolled,
        jht_enrolled: enr.jht_enrolled,
        jp_enrolled: enr.jp_enrolled,
        pph21_enrolled: enr.pph21_enrolled,
      })
      .eq("id", comp.id);
  }

  revalidatePath(`/employees/${employeeId}`);
  return { success: "Potongan gaji disimpan." };
}

/**
 * Save which earnings (allowances / tunjangan) apply to one employee: either
 * assign them to a reusable group template, or pick earnings manually with an
 * optional per-person fixed-amount override. Mirrors `updateEmployeeDeductions`.
 */
export async function updateEmployeeEarnings(
  _prev: EditState,
  formData: FormData,
): Promise<EditState> {
  const employeeId = String(formData.get("employeeId") ?? "");
  if (!employeeId) return { error: "Data tidak valid" };

  const active = await getActiveCompany();
  if (!active) return { error: "Tidak ada perusahaan aktif." };
  if (!isAdminRole(active.role)) {
    return { error: "Hanya pemilik/admin yang dapat mengubah tunjangan." };
  }

  const supabase = createClient();
  const db = supabase;
  const mode = formData.get("mode") === "group" ? "group" : "manual";

  if (mode === "group") {
    const groupId = String(formData.get("groupId") ?? "");
    if (!groupId) return { error: "Pilih grup tunjangan." };
    // Group assignment is the source of truth → clear any manual selections.
    await db.from("employee_earning").delete().eq("company_id", active.id).eq("employee_id", employeeId);
    const { error } = await db
      .from("employee_earning_group")
      .upsert({ company_id: active.id, employee_id: employeeId, group_id: groupId }, { onConflict: "employee_id" });
    if (error) return { error: error.message };
  } else {
    // Manual → clear any group assignment, then replace the per-employee rows.
    await db.from("employee_earning_group").delete().eq("company_id", active.id).eq("employee_id", employeeId);
    await db.from("employee_earning").delete().eq("company_id", active.id).eq("employee_id", employeeId);

    const customIds = formData.getAll("custom").map(String).filter(Boolean);
    const rows = customIds.map((id) => {
      const raw = formData.get(`override:${id}`);
      const override = raw == null || String(raw).trim() === "" ? null : Number(raw);
      return {
        company_id: active.id,
        employee_id: employeeId,
        custom_type_id: id,
        amount_override: override != null && Number.isFinite(override) ? Math.round(override) : null,
        enabled: true,
      };
    });
    if (rows.length > 0) {
      const { error } = await db.from("employee_earning").insert(rows);
      if (error) return { error: error.message };
    }
  }

  revalidatePath(`/employees/${employeeId}`);
  return { success: "Tunjangan disimpan." };
}

const manualDeductionSchema = z.object({
  employeeId: z.string().uuid(),
  amount: z.coerce.number().int().positive("Masukkan nominal potongan."),
  reason: z.string().trim().min(2, "Alasan wajib diisi.").max(200),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Tanggal tidak valid.").optional().or(z.literal("")),
});

/**
 * Record a one-off manual deduction for an employee (e.g. an absence), with a
 * mandatory reason. Owner/admin only; the dated entry is subtracted from net pay
 * in the run period it falls in.
 */
export async function createManualDeduction(
  _prev: EditState,
  formData: FormData,
): Promise<EditState> {
  const parsed = manualDeductionSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Data tidak valid." };

  const active = await getActiveCompany();
  if (!active) return { error: "Tidak ada perusahaan aktif." };
  if (!isAdminRole(active.role)) {
    return { error: "Hanya pemilik/admin yang dapat menambah potongan." };
  }

  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { error } = await supabase.from("employee_manual_deduction").insert({
    company_id: active.id,
    employee_id: parsed.data.employeeId,
    amount: parsed.data.amount,
    reason: parsed.data.reason,
    date: parsed.data.date || null,
    created_by: user?.id ?? null,
  });
  if (error) return { error: error.message };

  revalidatePath(`/employees/${parsed.data.employeeId}`);
  return { success: "Potongan dicatat." };
}

export async function deleteManualDeduction(formData: FormData): Promise<void> {
  const id = String(formData.get("id") ?? "");
  const employeeId = String(formData.get("employeeId") ?? "");
  if (!id) return;

  const active = await getActiveCompany();
  if (!active || !isAdminRole(active.role)) return;

  const supabase = createClient();
  await supabase
    .from("employee_manual_deduction")
    .delete()
    .eq("id", id)
    .eq("company_id", active.id);

  revalidatePath(`/employees/${employeeId}`);
}
