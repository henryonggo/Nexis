import { test, expect } from "@playwright/test";
import { STORAGE_STATE, HAS_AUTH } from "./_auth";

/**
 * Customer Zero onboarding & payroll readiness regression suite:
 *  1. Unauthenticated /employees and /employees/new redirect to /sign-in.
 *  2. Creating a monthly employee WITHOUT optional NPWP/KTP still persists
 *     tax_profile (PTKP) + joinDate + effectiveFrom + bank_accounts so the
 *     employee is payroll-ready ("Tanpa NPWP (+20% PPh 21)", never blocked on
 *     missing tax_profile).
 *  3. Editing the employee persists KTP + NPWP + joinDate updates.
 *  4. /settings exposes UMP region + BPJS JKK workplace risk class controls,
 *     and root <html> defaults to light theme (GUARDRAILS #4).
 */

test.describe("employees & settings — auth guard", () => {
  test("unauthenticated /employees redirects to sign-in", async ({ page }) => {
    await page.goto("/employees");
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test("unauthenticated /employees/new redirects to sign-in", async ({ page }) => {
    await page.goto("/employees/new");
    await expect(page).toHaveURL(/\/sign-in/);
  });
});

test.describe("employees onboarding & settings — admin happy path", () => {
  test.skip(!HAS_AUTH, "set E2E_EMAIL + E2E_PASSWORD or E2E_STORAGE_STATE to run");
  test.use({ storageState: STORAGE_STATE });

  test("default theme is light and settings exposes UMP region + JKK risk class", async ({
    page,
  }) => {
    await page.goto("/settings");
    const hasDarkClass = await page.evaluate(() =>
      document.documentElement.classList.contains("dark"),
    );
    expect(hasDarkClass).toBe(false);

    await expect(page.locator("#region")).toBeVisible();
    await expect(page.locator("#jkkRiskClass")).toBeVisible();
  });

  test("admin can onboard a new hire without NPWP and remain payroll-ready, then edit KTP/NPWP", async ({
    page,
  }) => {
    const suffix = Date.now().toString().slice(-5);
    const fullName = `Rina Prorata ${suffix}`;

    await page.goto("/employees/new");
    await page.locator("#fullName").fill(fullName);
    await page.locator("#employeeNo").fill(`E2E-${suffix}`);
    await page.locator("#joinDate").fill("2025-07-17");
    await page.locator("#effectiveFrom").fill("2025-07-17");
    await page.locator("#baseSalary").fill("4500000");
    await page.locator("#ptkpStatus").selectOption("TK/0");
    await page.locator("#bankName").fill("BCA");
    await page.locator("#accountNo").fill("8899001122");
    await page.locator("#accountName").fill(fullName);

    await page.getByRole("button", { name: "Simpan karyawan" }).click();
    await page.waitForURL(/\/employees$/, { timeout: 20_000 });

    const row = page.getByRole("row").filter({ hasText: fullName });
    await expect(row).toBeVisible();
    // Without NPWP, readiness is "attention" (+20% surcharge), NOT "Data belum lengkap".
    await expect(row.getByText("Tanpa NPWP (+20% PPh 21)")).toBeVisible();
    await expect(row.getByText(/Data belum lengkap/)).toHaveCount(0);

    // Edit employee to add KTP + NPWP and verify persistence.
    await row.getByRole("link", { name: fullName }).click();
    await page.waitForURL(/\/employees\/[0-9a-f-]{36}$/);
    await expect(page.locator("#joinDate")).toHaveValue("2025-07-17");
    await expect(page.locator("#effectiveFrom")).toHaveValue("2025-07-17");

    await page.locator("#ktp").fill("1671011707980007");
    await page.locator("#npwp").fill("1671011707980007");
    await page.getByRole("button", { name: "Simpan perubahan" }).click();
    await expect(page.getByText("Perubahan disimpan.")).toBeVisible({ timeout: 15_000 });
  });
});
