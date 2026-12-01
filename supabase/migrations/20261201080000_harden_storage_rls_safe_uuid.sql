-- ============================================================================
-- Nexis — Harden all storage.objects RLS policies with safe_cast_uuid +
--         explicit company_id binding + explicit admin WITH CHECK guards
-- ============================================================================
--
-- Background:
--   Migration 20260619090000 replaced bare `cast(split_part(name, '/', 1) as uuid)`
--   with `public.safe_cast_uuid(...)` on only two policies (`payslips_bucket: select`
--   and `reports_bucket: select admin`). Twelve other active policies on
--   `storage.objects` (including `FOR ALL` admin-write policies evaluated on
--   SELECT) still cast `split_part(name, ...)` directly to `uuid`, so any
--   non-UUID object name (e.g. `.emptyFolderPlaceholder` or malformed prefix)
--   causes Postgres to throw `22P02: invalid input syntax for type uuid`.
--
--   In addition, several employee-scoped policies matched `employees.id` without
--   verifying `employees.company_id = safe_cast_uuid(split_part(name, '/', 1))`,
--   allowing a multi-company user to reference an employee ID from Company A
--   under Company B's storage folder prefix.
--
--   This migration updates all 14 active `storage.objects` policies across all
--   6 buckets (`selfies`, `attendance-selfies`, `payslips`, `leave-attachments`,
--   `claim-receipts`, `reports`) to use `public.safe_cast_uuid(...)`, bind
--   employee checks to the path's `company_id`, and include explicit `WITH CHECK`
--   clauses on every `FOR ALL` admin-write policy.

-- ── 1. selfies ───────────────────────────────────────────────────────────────

drop policy if exists "selfies: select" on storage.objects;
create policy "selfies: select" on storage.objects
  for select using (
    bucket_id = 'selfies'
    and (
      auth.uid() = owner
      or public.user_role_in_company(public.safe_cast_uuid(split_part(name, '/', 1)))
        in ('owner', 'admin', 'manager')
    )
  );

drop policy if exists "selfies: insert" on storage.objects;
create policy "selfies: insert" on storage.objects
  for insert with check (
    bucket_id = 'selfies'
    and auth.uid() = owner
    and public.user_has_company_access(public.safe_cast_uuid(split_part(name, '/', 1)))
    and exists (
      select 1 from public.employees
      where id = public.safe_cast_uuid(split_part(name, '/', 2))
        and company_id = public.safe_cast_uuid(split_part(name, '/', 1))
        and user_id = auth.uid()
    )
  );

-- ── 2. attendance-selfies ────────────────────────────────────────────────────

drop policy if exists "attendance-selfies: select" on storage.objects;
create policy "attendance-selfies: select" on storage.objects
  for select using (
    bucket_id = 'attendance-selfies'
    and (
      auth.uid() = owner
      or public.user_role_in_company(public.safe_cast_uuid(split_part(name, '/', 1)))
        in ('owner', 'admin', 'manager')
    )
  );

drop policy if exists "attendance-selfies: insert" on storage.objects;
create policy "attendance-selfies: insert" on storage.objects
  for insert with check (
    bucket_id = 'attendance-selfies'
    and auth.uid() = owner
    and public.user_has_company_access(public.safe_cast_uuid(split_part(name, '/', 1)))
    and exists (
      select 1 from public.employees
      where id = public.safe_cast_uuid(split_part(name, '/', 2))
        and company_id = public.safe_cast_uuid(split_part(name, '/', 1))
        and user_id = auth.uid()
    )
  );

drop policy if exists "attendance-selfies: admin write" on storage.objects;
create policy "attendance-selfies: admin write" on storage.objects
  for all using (
    bucket_id = 'attendance-selfies'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  )
  with check (
    bucket_id = 'attendance-selfies'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  );

-- ── 3. payslips ──────────────────────────────────────────────────────────────

drop policy if exists "payslips_bucket: select" on storage.objects;
create policy "payslips_bucket: select" on storage.objects
  for select using (
    bucket_id = 'payslips'
    and (
      public.user_role_in_company(public.safe_cast_uuid(split_part(name, '/', 1)))
        in ('owner', 'admin', 'accountant')
      or exists (
        select 1 from public.employees
        where id = public.safe_cast_uuid(split_part(name, '/', 2))
          and company_id = public.safe_cast_uuid(split_part(name, '/', 1))
          and user_id = auth.uid()
      )
    )
  );

drop policy if exists "payslips_bucket: admin write" on storage.objects;
create policy "payslips_bucket: admin write" on storage.objects
  for all using (
    bucket_id = 'payslips'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  )
  with check (
    bucket_id = 'payslips'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  );

-- ── 4. leave-attachments ─────────────────────────────────────────────────────

drop policy if exists "leave-attachments: select" on storage.objects;
create policy "leave-attachments: select" on storage.objects
  for select using (
    bucket_id = 'leave-attachments'
    and (
      public.user_role_in_company(public.safe_cast_uuid(split_part(name, '/', 1)))
        in ('owner', 'admin', 'manager')
      or exists (
        select 1 from public.employees
        where id = public.safe_cast_uuid(split_part(name, '/', 2))
          and company_id = public.safe_cast_uuid(split_part(name, '/', 1))
          and user_id = auth.uid()
      )
    )
  );

drop policy if exists "leave-attachments: insert" on storage.objects;
create policy "leave-attachments: insert" on storage.objects
  for insert with check (
    bucket_id = 'leave-attachments'
    and exists (
      select 1 from public.employees
      where id = public.safe_cast_uuid(split_part(name, '/', 2))
        and company_id = public.safe_cast_uuid(split_part(name, '/', 1))
        and user_id = auth.uid()
    )
  );

drop policy if exists "leave-attachments: admin write" on storage.objects;
create policy "leave-attachments: admin write" on storage.objects
  for all using (
    bucket_id = 'leave-attachments'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  )
  with check (
    bucket_id = 'leave-attachments'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  );

-- ── 5. claim-receipts ────────────────────────────────────────────────────────

drop policy if exists "claim-receipts: select" on storage.objects;
create policy "claim-receipts: select" on storage.objects
  for select using (
    bucket_id = 'claim-receipts'
    and (
      public.user_role_in_company(public.safe_cast_uuid(split_part(name, '/', 1)))
        in ('owner', 'admin', 'manager')
      or exists (
        select 1 from public.employees
        where id = public.safe_cast_uuid(split_part(name, '/', 2))
          and company_id = public.safe_cast_uuid(split_part(name, '/', 1))
          and user_id = auth.uid()
      )
    )
  );

drop policy if exists "claim-receipts: insert" on storage.objects;
create policy "claim-receipts: insert" on storage.objects
  for insert with check (
    bucket_id = 'claim-receipts'
    and exists (
      select 1 from public.employees
      where id = public.safe_cast_uuid(split_part(name, '/', 2))
        and company_id = public.safe_cast_uuid(split_part(name, '/', 1))
        and user_id = auth.uid()
    )
  );

drop policy if exists "claim-receipts: admin write" on storage.objects;
create policy "claim-receipts: admin write" on storage.objects
  for all using (
    bucket_id = 'claim-receipts'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  )
  with check (
    bucket_id = 'claim-receipts'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  );

-- ── 6. reports ───────────────────────────────────────────────────────────────

drop policy if exists "reports_bucket: select admin" on storage.objects;
create policy "reports_bucket: select admin" on storage.objects
  for select using (
    bucket_id = 'reports'
    and public.user_role_in_company(public.safe_cast_uuid(split_part(name, '/', 1)))
      in ('owner', 'admin', 'manager', 'accountant')
  );

drop policy if exists "reports_bucket: admin write" on storage.objects;
create policy "reports_bucket: admin write" on storage.objects
  for all using (
    bucket_id = 'reports'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  )
  with check (
    bucket_id = 'reports'
    and public.user_is_company_admin(public.safe_cast_uuid(split_part(name, '/', 1)))
  );
