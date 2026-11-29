-- ============================================================================
-- pgTAP tests for PMK 168/2023 TER rate table integrity & readiness edge cases
-- ============================================================================

begin;
select plan(12);

create extension if not exists pgtap;

-- ── 1. Seeded TER bands are contiguous, non-overlapping, and monotonic ──────
select is(
  (select count(*)::int from public.ter_rates where effective_from = '2024-01-01'),
  129,
  'Exactly 129 statutory TER bands are seeded for PMK 168/2023'
);

-- Every category starts at 0 and ends with a single open-ended top band
select is(
  (select count(*)::int from public.ter_rates where income_lower = 0 and effective_from = '2024-01-01'),
  3,
  'Categories A, B, and C each have a 0-rupiah starting band'
);

select is(
  (select count(*)::int from public.ter_rates where income_upper is null and effective_from = '2024-01-01'),
  3,
  'Categories A, B, and C each have one open-ended top band'
);

-- Contiguity check: for every adjacent band pair in a category, next.income_lower = prev.income_upper + 1
select is(
  (
    with ordered as (
      select
        category,
        income_lower,
        income_upper,
        rate_bps,
        lag(income_upper) over (partition by category order by income_lower) as prev_upper,
        lag(rate_bps) over (partition by category order by income_lower) as prev_bps
      from public.ter_rates
      where effective_from = '2024-01-01'
    )
    select count(*)::int
    from ordered
    where prev_upper is not null
      and (income_lower <> prev_upper + 1 or rate_bps < prev_bps)
  ),
  0,
  'Zero band gaps, overlaps, or rate inversions across TER categories A, B, and C'
);

-- Regression check for Category B Rp 12,500,001 .. 13,750,000 (must be 300 bps = 3.00%, never 2300 bps)
select is(
  (
    select rate_bps
    from public.ter_rates
    where category = 'B'
      and effective_from = '2024-01-01'
      and income_lower <= 13000000
    order by income_lower desc
    limit 1
  ),
  300,
  'Category B gross Rp 13,000,000 resolves to 300 bps (3.00%)'
);

-- Regression check for Category A Rp 46,000,000 (must be 1700 bps = 17.00%, never 3000 bps)
select is(
  (
    select rate_bps
    from public.ter_rates
    where category = 'A'
      and effective_from = '2024-01-01'
      and income_lower <= 46000000
    order by income_lower desc
    limit 1
  ),
  1700,
  'Category A gross Rp 46,000,000 resolves to 1700 bps (17.00%)'
);

-- Regression check for Category C Rp 49,000,000 (must be 1000 bps = 10.00%, never 2900 bps)
select is(
  (
    select rate_bps
    from public.ter_rates
    where category = 'C'
      and effective_from = '2024-01-01'
      and income_lower <= 49000000
    order by income_lower desc
    limit 1
  ),
  1000,
  'Category C gross Rp 49,000,000 resolves to 1000 bps (10.00%)'
);

-- ── 2. Constraints reject duplicate lower bounds and inverted ranges ────────
select throws_ok(
  $$ insert into public.ter_rates (category, income_lower, income_upper, rate_bps, effective_from)
     values ('B', 12500001, 157000000, 2300, '2024-01-01') $$,
  '23505',
  null,
  'Unique constraint blocks duplicate (category, income_lower, effective_from)'
);

select throws_ok(
  $$ insert into public.ter_rates (category, income_lower, income_upper, rate_bps, effective_from)
     values ('A', 20000000, 10000000, 500, '2027-01-01') $$,
  '23514',
  null,
  'Check constraint blocks income_lower > income_upper'
);

-- ── 3. get_payroll_readiness rejects 0-rupiah salary and blank account_no ───
insert into auth.users (id, email) values
  ('99999999-1111-1111-1111-111111111111', 'owner-ter-test@nexis.local');

insert into public.companies (id, name, created_by) values
  ('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'TER Test Co', '99999999-1111-1111-1111-111111111111');

insert into public.company_members (company_id, user_id, role) values
  ('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '99999999-1111-1111-1111-111111111111', 'owner');

insert into public.employees (id, company_id, full_name, status) values
  ('99999999-eeee-eeee-eeee-eeeeeeeeeeee', '99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Zero Salary Emp', 'active');

insert into public.compensation (company_id, employee_id, base_salary)
values ('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '99999999-eeee-eeee-eeee-eeeeeeeeeeee', 0);

insert into public.tax_profile (company_id, employee_id, ptkp_status)
values ('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '99999999-eeee-eeee-eeee-eeeeeeeeeeee', 'TK/0');

insert into public.bank_accounts (company_id, employee_id, bank_name, account_no, account_name)
values ('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '99999999-eeee-eeee-eeee-eeeeeeeeeeee', 'BCA', '   ', 'Zero Salary Emp');

select set_config('role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '99999999-1111-1111-1111-111111111111', 'role', 'authenticated')::text,
  true
);

select is(
  (select has_compensation from public.get_payroll_readiness('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa') where employee_id = '99999999-eeee-eeee-eeee-eeeeeeeeeeee'),
  false,
  'base_salary = 0 with no daily_rate does not satisfy has_compensation'
);

select is(
  (select has_bank_account from public.get_payroll_readiness('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa') where employee_id = '99999999-eeee-eeee-eeee-eeeeeeeeeeee'),
  false,
  'Whitespace-only account_no does not satisfy has_bank_account'
);

select is(
  (select is_ready from public.get_payroll_readiness('99999999-aaaa-aaaa-aaaa-aaaaaaaaaaaa') where employee_id = '99999999-eeee-eeee-eeee-eeeeeeeeeeee'),
  false,
  'Employee with zero salary and blank account_no is marked is_ready = false'
);

select * from finish();
rollback;
