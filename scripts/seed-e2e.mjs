#!/usr/bin/env node
/**
 * Deterministic E2E fixture seeder for local Supabase & GitHub Actions CI
 * (GUARDRAILS #5).
 *
 * Uses GoTrue's official Admin API + real `create_company_with_owner` RPC so
 * every auth/company trigger runs identically to production sign-up, then
 * provisions:
 *  - Owner account:    e2e-owner@nexis.local    (role: owner)
 *  - Employee account: e2e-employee@nexis.local (role: employee, linked)
 *  - Company:          CV Beras Wortel E2E (Starter plan, NPWP set, Sumatera Selatan)
 *  - 3 payroll-ready monthly employees (compensation effective 2025-01-01,
 *    tax_profile, primary bank_accounts) so /payroll/new, /approvals,
 *    /deductions, /earnings, /attendance, /leave, /loans, /reports, /billing
 *    happy-path Playwright specs all execute without skipping.
 *
 * Idempotent: safe to re-run against an already-seeded local stack.
 */

const SUPABASE_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321").replace(
  /\/$/,
  "",
);
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const OWNER_EMAIL = process.env.E2E_EMAIL ?? "e2e-owner@nexis.local";
const OWNER_PASSWORD = process.env.E2E_PASSWORD ?? "NexisE2ePass!2026";
const EMPLOYEE_EMAIL = process.env.E2E_EMPLOYEE_EMAIL ?? "e2e-employee@nexis.local";
const EMPLOYEE_PASSWORD = process.env.E2E_EMPLOYEE_PASSWORD ?? "NexisE2ePass!2026";

if (!ANON_KEY || !SERVICE_ROLE_KEY) {
  console.error(
    "Missing NEXT_PUBLIC_SUPABASE_ANON_KEY or SUPABASE_SERVICE_ROLE_KEY environment variables.",
  );
  process.exit(1);
}

const serviceHeaders = {
  apikey: SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
  "Content-Type": "application/json",
};

async function apiJson(url, options = {}) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(url, options);
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (res.ok) return body;
    if (res.status >= 500 && attempt < 4) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      continue;
    }
    throw new Error(`${options.method ?? "GET"} ${url} -> ${res.status}: ${text}`);
  }
  return null;
}

async function ensureAuthUser(email, password, fullName) {
  const list = await apiJson(`${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=200`, {
    headers: serviceHeaders,
  });
  const existing = (list?.users ?? []).find(
    (u) => u.email?.toLowerCase() === email.toLowerCase(),
  );
  if (existing) {
    await apiJson(`${SUPABASE_URL}/auth/v1/admin/users/${existing.id}`, {
      method: "PUT",
      headers: serviceHeaders,
      body: JSON.stringify({
        password,
        email_confirm: true,
        user_metadata: { full_name: fullName },
      }),
    });
    return existing.id;
  }

  const created = await apiJson(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: serviceHeaders,
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName },
    }),
  });
  return created.id;
}

async function signInWithPassword(email, password) {
  const token = await apiJson(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      apikey: ANON_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email, password }),
  });
  return token.access_token;
}

async function ensureCompanyForOwner(ownerId, ownerAccessToken) {
  const memberships = await apiJson(
    `${SUPABASE_URL}/rest/v1/company_members?user_id=eq.${ownerId}&role=eq.owner&select=company_id`,
    { headers: serviceHeaders },
  );
  if (memberships.length > 0) {
    return memberships[0].company_id;
  }

  const companyId = await apiJson(`${SUPABASE_URL}/rest/v1/rpc/create_company_with_owner`, {
    method: "POST",
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${ownerAccessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_name: "CV Beras Wortel E2E",
      p_industry: "Agribisnis",
    }),
  });
  return companyId;
}

async function seedRoster(companyId, employeeUserId) {
  // Reset any prior E2E payroll_runs so the /payroll/new happy-path spec is idempotent.
  await apiJson(`${SUPABASE_URL}/rest/v1/payroll_runs?company_id=eq.${companyId}`, {
    method: "DELETE",
    headers: serviceHeaders,
  });

  // Configure Starter plan + NPWP so monthly payroll approval & >5 employee tests pass.
  await apiJson(`${SUPABASE_URL}/rest/v1/company_billing?company_id=eq.${companyId}`, {
    method: "PATCH",
    headers: serviceHeaders,
    body: JSON.stringify({
      plan: "starter",
      npwp: "0123456789012345",
      bpjs_kes_no: "8800123456",
      bpjs_tk_no: "9900123456",
      billing_email: OWNER_EMAIL,
    }),
  });

  await apiJson(`${SUPABASE_URL}/rest/v1/company_settings?company_id=eq.${companyId}`, {
    method: "PATCH",
    headers: serviceHeaders,
    body: JSON.stringify({
      region: "Sumatera Selatan",
      jkk_risk_class: "medium",
      workweek_days: 5,
      work_days: [1, 2, 3, 4, 5],
    }),
  });

  const rosterSpec = [
    {
      employee_no: "E2E-001",
      full_name: "Budi Santoso",
      email: "budi.e2e@nexis.local",
      position: "Kepala Gudang",
      department: "Operasional",
      join_date: "2025-01-01",
      base_salary: 8_000_000,
      ptkp_status: "K/1",
      npwp: "1234567890123456",
      ktp: "1671010101900001",
      bank_name: "BCA",
      account_no: "1234567890",
      user_id: null,
    },
    {
      employee_no: "E2E-002",
      full_name: "Siti Aminah",
      email: "siti.e2e@nexis.local",
      position: "Staf Keuangan",
      department: "Keuangan",
      join_date: "2025-01-01",
      base_salary: 6_500_000,
      ptkp_status: "TK/0",
      npwp: "2345678901234567",
      ktp: "1671010202920002",
      bank_name: "Mandiri",
      account_no: "1130012345678",
      user_id: null,
    },
    {
      employee_no: "E2E-003",
      full_name: "Andi Wijaya",
      email: EMPLOYEE_EMAIL,
      position: "Operator Penggilingan",
      department: "Produksi",
      join_date: "2025-01-01",
      base_salary: 5_200_000,
      ptkp_status: "TK/0",
      npwp: "3456789012345678",
      ktp: "1671010303950003",
      bank_name: "BRI",
      account_no: "005801001234567",
      user_id: employeeUserId,
    },
  ];

  let linkedEmployeeId = null;

  for (const spec of rosterSpec) {
    const existing = await apiJson(
      `${SUPABASE_URL}/rest/v1/employees?company_id=eq.${companyId}&employee_no=eq.${encodeURIComponent(spec.employee_no)}&select=id`,
      { headers: serviceHeaders },
    );

    let empId;
    if (existing.length > 0) {
      empId = existing[0].id;
      await apiJson(`${SUPABASE_URL}/rest/v1/employees?id=eq.${empId}`, {
        method: "PATCH",
        headers: serviceHeaders,
        body: JSON.stringify({
          full_name: spec.full_name,
          email: spec.email,
          position: spec.position,
          department: spec.department,
          join_date: spec.join_date,
          status: "active",
          employment_type: "permanent",
          user_id: spec.user_id,
        }),
      });
    } else {
      const inserted = await apiJson(`${SUPABASE_URL}/rest/v1/employees`, {
        method: "POST",
        headers: { ...serviceHeaders, Prefer: "return=representation" },
        body: JSON.stringify({
          company_id: companyId,
          employee_no: spec.employee_no,
          full_name: spec.full_name,
          email: spec.email,
          position: spec.position,
          department: spec.department,
          join_date: spec.join_date,
          status: "active",
          employment_type: "permanent",
          user_id: spec.user_id,
        }),
      });
      empId = inserted[0].id;
    }

    if (spec.user_id) linkedEmployeeId = empId;

    const compRows = await apiJson(
      `${SUPABASE_URL}/rest/v1/compensation?employee_id=eq.${empId}&select=id`,
      { headers: serviceHeaders },
    );
    if (compRows.length === 0) {
      await apiJson(`${SUPABASE_URL}/rest/v1/compensation`, {
        method: "POST",
        headers: serviceHeaders,
        body: JSON.stringify({
          company_id: companyId,
          employee_id: empId,
          base_salary: spec.base_salary,
          daily_rate: 0,
          pay_frequency: "monthly",
          payment_method: "bank",
          effective_from: "2025-01-01",
        }),
      });
    }

    await apiJson(`${SUPABASE_URL}/rest/v1/tax_profile?on_conflict=employee_id`, {
      method: "POST",
      headers: { ...serviceHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        company_id: companyId,
        employee_id: empId,
        ptkp_status: spec.ptkp_status,
        has_npwp: true,
        npwp: spec.npwp,
        ktp: spec.ktp,
      }),
    });

    const bankRows = await apiJson(
      `${SUPABASE_URL}/rest/v1/bank_accounts?employee_id=eq.${empId}&is_primary=eq.true&select=id`,
      { headers: serviceHeaders },
    );
    if (bankRows.length === 0) {
      await apiJson(`${SUPABASE_URL}/rest/v1/bank_accounts`, {
        method: "POST",
        headers: serviceHeaders,
        body: JSON.stringify({
          company_id: companyId,
          employee_id: empId,
          bank_name: spec.bank_name,
          account_no: spec.account_no,
          account_name: spec.full_name,
          is_primary: true,
        }),
      });
    }
  }

  // Ensure employee user is a company_member with role = 'employee'.
  const empMembership = await apiJson(
    `${SUPABASE_URL}/rest/v1/company_members?company_id=eq.${companyId}&user_id=eq.${employeeUserId}&select=id`,
    { headers: serviceHeaders },
  );
  if (empMembership.length === 0) {
    await apiJson(`${SUPABASE_URL}/rest/v1/company_members`, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify({
        company_id: companyId,
        user_id: employeeUserId,
        role: "employee",
        employee_id: linkedEmployeeId,
      }),
    });
  }
}

async function main() {
  const ownerId = await ensureAuthUser(OWNER_EMAIL, OWNER_PASSWORD, "Pemilik E2E");
  const employeeUserId = await ensureAuthUser(EMPLOYEE_EMAIL, EMPLOYEE_PASSWORD, "Andi Wijaya");
  const ownerToken = await signInWithPassword(OWNER_EMAIL, OWNER_PASSWORD);
  const companyId = await ensureCompanyForOwner(ownerId, ownerToken);
  await seedRoster(companyId, employeeUserId);
  console.log(
    `Seeded E2E fixtures: company=${companyId} owner=${OWNER_EMAIL} employee=${EMPLOYEE_EMAIL}`,
  );
}

main().catch((err) => {
  console.error("E2E seed failed:", err);
  process.exit(1);
});
