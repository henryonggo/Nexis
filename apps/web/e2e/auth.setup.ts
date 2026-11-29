import { test as setup, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { STORAGE_STATE, EMPLOYEE_STORAGE_STATE } from "./_auth";

/**
 * Produces the signed-in admin (and optional non-admin employee) sessions that
 * the happy-path specs reuse via `storageState`. Runs first (as a Playwright
 * "setup" project dependency).
 *
 * Provide seeded credentials via env:
 *   E2E_EMAIL=...           E2E_PASSWORD=...
 *   E2E_EMPLOYEE_EMAIL=...  E2E_EMPLOYEE_PASSWORD=...
 * When absent, each step skips so unauthenticated guard tests still run standalone.
 *
 * Selectors are locale-independent (ids / submit role) so this works regardless
 * of the active NEXIS_LOCALE.
 */
const email = process.env.E2E_EMAIL;
const password = process.env.E2E_PASSWORD;
const employeeEmail = process.env.E2E_EMPLOYEE_EMAIL;
const employeePassword = process.env.E2E_EMPLOYEE_PASSWORD;

setup("authenticate admin", async ({ page }) => {
  setup.skip(!email || !password, "set E2E_EMAIL + E2E_PASSWORD to generate a signed-in session");

  await page.goto("/sign-in");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.locator('button[type="submit"]').click();

  await page.waitForURL(/\/(dashboard|onboarding)/, { timeout: 30_000 });
  await expect(page).not.toHaveURL(/\/sign-in/);

  fs.mkdirSync(path.dirname(STORAGE_STATE), { recursive: true });
  await page.context().storageState({ path: STORAGE_STATE });
});

setup("authenticate employee", async ({ page }) => {
  setup.skip(
    !employeeEmail || !employeePassword,
    "set E2E_EMPLOYEE_EMAIL + E2E_EMPLOYEE_PASSWORD to generate an employee session",
  );

  await page.goto("/sign-in");
  await page.locator("#email").fill(employeeEmail!);
  await page.locator("#password").fill(employeePassword!);
  await page.locator('button[type="submit"]').click();

  await page.waitForURL(/\/(dashboard|onboarding)/, { timeout: 30_000 });
  await expect(page).not.toHaveURL(/\/sign-in/);

  fs.mkdirSync(path.dirname(EMPLOYEE_STORAGE_STATE), { recursive: true });
  await page.context().storageState({ path: EMPLOYEE_STORAGE_STATE });
});
