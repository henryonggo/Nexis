-- ============================================================================
-- pgTAP tests — Storage RLS Safe UUID Casts & Cross-Company Path Isolation
-- (verifies migration 20261201080000_harden_storage_rls_safe_uuid.sql)
-- ============================================================================

begin;
create extension if not exists pgtap;
select plan(18);

-- ── 1. Setup Fixtures ────────────────────────────────────────────────────────
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'owner-a@storage-rls.local'),
  ('22222222-2222-2222-2222-222222222222', 'dual-emp@storage-rls.local'),
  ('33333333-3333-3333-3333-333333333333', 'owner-b@storage-rls.local');

insert into public.companies (id, name, created_by) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Company A', '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Company B', '33333333-3333-3333-3333-333333333333');

insert into public.company_billing (company_id, plan, free_seat_limit) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'free', 10),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'free', 10);

-- Dual user is an employee in Company A AND a member in Company B,
-- but their employee record `e222...` belongs ONLY to Company A.
insert into public.company_members (company_id, user_id, role) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'owner'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'employee'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '22222222-2222-2222-2222-222222222222', 'employee'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '33333333-3333-3333-3333-333333333333', 'owner');

insert into public.employees (id, company_id, user_id, full_name) values
  ('e2222222-2222-2222-2222-222222222222', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'Dual User in A');

create or replace function tests_authenticate_as(p_uid uuid) returns void
language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_uid::text, 'role', 'authenticated')::text, true);
end; $$;

-- Seed non-UUID objects across all 6 buckets + valid/cross-company objects
insert into storage.objects (id, bucket_id, name, owner) values
  ('a0000000-0000-0000-0000-000000000001', 'selfies', '.emptyFolderPlaceholder', '33333333-3333-3333-3333-333333333333'),
  ('a0000000-0000-0000-0000-000000000002', 'attendance-selfies', 'not-a-uuid/selfie.png', '33333333-3333-3333-3333-333333333333'),
  ('a0000000-0000-0000-0000-000000000003', 'payslips', 'not-a-uuid/slip.pdf', '33333333-3333-3333-3333-333333333333'),
  ('a0000000-0000-0000-0000-000000000004', 'leave-attachments', 'not-a-uuid/doc.pdf', '33333333-3333-3333-3333-333333333333'),
  ('a0000000-0000-0000-0000-000000000005', 'claim-receipts', 'not-a-uuid/receipt.png', '33333333-3333-3333-3333-333333333333'),
  ('a0000000-0000-0000-0000-000000000006', 'reports', 'not-a-uuid/export.xlsx', '33333333-3333-3333-3333-333333333333'),
  -- Valid Company A payslip for Dual User
  ('b0000000-0000-0000-0000-000000000001', 'payslips', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/e2222222-2222-2222-2222-222222222222/valid.pdf', '11111111-1111-1111-1111-111111111111'),
  -- Cross-company path: Company B prefix paired with Dual User's Company A employee_id
  ('c0000000-0000-0000-0000-000000000001', 'payslips', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/e2222222-2222-2222-2222-222222222222/spoof.pdf', '33333333-3333-3333-3333-333333333333'),
  ('c0000000-0000-0000-0000-000000000002', 'leave-attachments', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/e2222222-2222-2222-2222-222222222222/spoof.pdf', '33333333-3333-3333-3333-333333333333'),
  ('c0000000-0000-0000-0000-000000000003', 'claim-receipts', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/e2222222-2222-2222-2222-222222222222/spoof.pdf', '33333333-3333-3333-3333-333333333333');

-- ── 2. Catalog Check: zero raw split_part()::uuid casts remain ───────────────
-- 1.
select is(
  (
    select count(*)::int
    from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and (
        coalesce(qual, '') ~ 'split_part\([^)]*\)\)?::uuid'
        or coalesce(with_check, '') ~ 'split_part\([^)]*\)\)?::uuid'
      )
  ),
  0,
  'No storage.objects policy uses an unsafe raw split_part()::uuid cast'
);

-- ── 3. Non-UUID Path Robustness (zero 22P02 crashes) ─────────────────────────
select tests_authenticate_as('11111111-1111-1111-1111-111111111111');

-- 2.
select lives_ok(
  $$ select count(*) from storage.objects where bucket_id in ('selfies','attendance-selfies','payslips','leave-attachments','claim-receipts','reports') $$,
  'Company A owner querying all 6 buckets with non-UUID paths does not crash with 22P02'
);

-- 3.
select is(
  (
    select count(*)::int from storage.objects
    where id in (
      'a0000000-0000-0000-0000-000000000001',
      'a0000000-0000-0000-0000-000000000002',
      'a0000000-0000-0000-0000-000000000003',
      'a0000000-0000-0000-0000-000000000004',
      'a0000000-0000-0000-0000-000000000005',
      'a0000000-0000-0000-0000-000000000006'
    )
  ),
  0,
  'Non-UUID paths fail closed (0 rows visible to Company A owner)'
);

-- Outsider (Company B owner) querying Company A valid + non-UUID paths
select tests_authenticate_as('33333333-3333-3333-3333-333333333333');

-- 4.
select lives_ok(
  $$ select count(*) from storage.objects where bucket_id in ('selfies','attendance-selfies','payslips','leave-attachments','claim-receipts','reports') $$,
  'Company B owner querying all 6 buckets with non-UUID paths does not crash with 22P02'
);

-- 5.
select is(
  (select count(*)::int from storage.objects where id = 'b0000000-0000-0000-0000-000000000001'),
  0,
  'Company B owner cannot see Company A payslip'
);

-- ── 4. Malformed Insert Fails with 42501 (not 22P02) & Cross-Company Spoof ──
select tests_authenticate_as('22222222-2222-2222-2222-222222222222');

-- 6.
select throws_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('d0000000-0000-0000-0000-000000000001', 'selfies', 'not-a-uuid/bad/selfie.png', '22222222-2222-2222-2222-222222222222') $$,
  '42501',
  null,
  'Inserting non-UUID path into selfies fails cleanly with RLS 42501 (not 22P02)'
);

-- 7.
select throws_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('d0000000-0000-0000-0000-000000000002', 'leave-attachments', 'not-a-uuid/bad/doc.pdf', '22222222-2222-2222-2222-222222222222') $$,
  '42501',
  null,
  'Inserting non-UUID path into leave-attachments fails cleanly with RLS 42501 (not 22P02)'
);

-- 8. Cross-company spoof: Company B folder + Company A employee_id into selfies
select throws_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('d0000000-0000-0000-0000-000000000003', 'selfies', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/e2222222-2222-2222-2222-222222222222/spoof.png', '22222222-2222-2222-2222-222222222222') $$,
  '42501',
  null,
  'Dual-company user cannot upload to selfies under Company B prefix using Company A employee_id'
);

-- 9. Cross-company spoof: Company B folder + Company A employee_id into attendance-selfies
select throws_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('d0000000-0000-0000-0000-000000000004', 'attendance-selfies', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/e2222222-2222-2222-2222-222222222222/spoof.png', '22222222-2222-2222-2222-222222222222') $$,
  '42501',
  null,
  'Dual-company user cannot upload to attendance-selfies under Company B prefix using Company A employee_id'
);

-- 10. Cross-company read blocked on payslips
select is(
  (select count(*)::int from storage.objects where id = 'c0000000-0000-0000-0000-000000000001'),
  0,
  'Dual-company user cannot read payslips under Company B prefix using Company A employee_id'
);

-- 11. Cross-company read blocked on leave-attachments
select is(
  (select count(*)::int from storage.objects where id = 'c0000000-0000-0000-0000-000000000002'),
  0,
  'Dual-company user cannot read leave-attachments under Company B prefix using Company A employee_id'
);

-- 12. Cross-company read blocked on claim-receipts
select is(
  (select count(*)::int from storage.objects where id = 'c0000000-0000-0000-0000-000000000003'),
  0,
  'Dual-company user cannot read claim-receipts under Company B prefix using Company A employee_id'
);

-- 13. Valid own-company selfie insert succeeds
select lives_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('d0000000-0000-0000-0000-000000000005', 'selfies', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/e2222222-2222-2222-2222-222222222222/ok.png', '22222222-2222-2222-2222-222222222222') $$,
  'Dual-company user can upload to selfies under their true Company A employee path'
);

-- 14. Valid own-company attendance-selfie insert succeeds
select lives_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('d0000000-0000-0000-0000-000000000006', 'attendance-selfies', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/e2222222-2222-2222-2222-222222222222/ok.png', '22222222-2222-2222-2222-222222222222') $$,
  'Dual-company user can upload to attendance-selfies under their true Company A employee path'
);

-- 15. Valid own-company payslip read succeeds
select is(
  (select count(*)::int from storage.objects where id = 'b0000000-0000-0000-0000-000000000001'),
  1,
  'Dual-company user can read their true Company A payslip'
);

-- ── 5. Admin Write WITH CHECK Isolation ──────────────────────────────────────
select tests_authenticate_as('11111111-1111-1111-1111-111111111111');

-- 16.
select lives_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('e0000000-0000-0000-0000-000000000001', 'reports', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/reports/ok.xlsx', '11111111-1111-1111-1111-111111111111') $$,
  'Company A owner can write to reports under Company A prefix'
);

-- 17.
select throws_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('e0000000-0000-0000-0000-000000000002', 'reports', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/reports/cross.xlsx', '11111111-1111-1111-1111-111111111111') $$,
  '42501',
  null,
  'Company A owner cannot write to reports under Company B prefix'
);

-- 18.
select throws_ok(
  $$ insert into storage.objects (id, bucket_id, name, owner)
     values ('e0000000-0000-0000-0000-000000000003', 'payslips', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/e2222222-2222-2222-2222-222222222222/cross.pdf', '11111111-1111-1111-1111-111111111111') $$,
  '42501',
  null,
  'Company A owner cannot write to payslips under Company B prefix'
);

select * from finish();
rollback;
