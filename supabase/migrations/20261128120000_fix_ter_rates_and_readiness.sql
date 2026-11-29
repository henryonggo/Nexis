-- ============================================================================
-- Nexis — Fix PMK 168/2023 TER rate typos, harden ter_rates constraints,
--         and align get_payroll_readiness with agent/app readiness gates
-- ============================================================================

-- ── 1. Repair the three missing-zero typos in existing seeded ter_rates rows ─
-- Category A: 454,000,001 .. 550,000,000 (30.00%) was seeded as 45,400,001
update public.ter_rates
set income_lower = 454000001
where category = 'A'
  and income_lower = 45400001
  and income_upper = 550000000
  and rate_bps = 3000;

-- Category B: 125,000,001 .. 157,000,000 (23.00%) was seeded as 12,500,001
-- (collided with the 12,500,001 .. 13,750,000 3.00% band)
update public.ter_rates
set income_lower = 125000001
where category = 'B'
  and income_lower = 12500001
  and income_upper = 157000000
  and rate_bps = 2300;

-- Category C: 482,000,001 .. 604,000,000 (29.00%) was seeded as 48,200,001
update public.ter_rates
set income_lower = 482000001
where category = 'C'
  and income_lower = 48200001
  and income_upper = 604000000
  and rate_bps = 2900;

-- ── 2. Prevent duplicate lower bounds or inverted TER bands in the future ────
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'ter_rates_bounds_check'
      and conrelid = 'public.ter_rates'::regclass
  ) then
    alter table public.ter_rates
      add constraint ter_rates_bounds_check
      check (income_lower >= 0 and (income_upper is null or income_lower <= income_upper));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'ter_rates_category_lower_effective_uniq'
      and conrelid = 'public.ter_rates'::regclass
  ) then
    alter table public.ter_rates
      add constraint ter_rates_category_lower_effective_uniq
      unique (category, income_lower, effective_from);
  end if;
end $$;

-- ── 3. Ensure Sumatera Selatan 2026 UMP exists on already-seeded DBs ─────────
insert into public.minimum_wages (region, amount, effective_from)
select 'Sumatera Selatan', 3942963, '2026-01-01'::date
where exists (select 1 from public.minimum_wages where region = 'DKI Jakarta')
  and not exists (
    select 1 from public.minimum_wages
    where region = 'Sumatera Selatan' and effective_from = '2026-01-01'::date
  );

-- ── 4. Tighten get_payroll_readiness so it agrees with agent/draft gates ─────
-- Requires positive compensation (base_salary > 0 or daily_rate > 0), a tax
-- profile row, and a non-empty bank account number (matching create_draft_payroll_run).
create or replace function public.get_payroll_readiness(p_company_id uuid)
returns table (
  employee_id uuid,
  full_name text,
  has_compensation boolean,
  has_tax_profile boolean,
  has_bank_account boolean,
  is_ready boolean,
  issues text[]
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  if not public.user_is_company_admin(p_company_id) then
    raise exception 'Unauthorized to view payroll readiness for this company';
  end if;

  return query
  with emp_checks as (
    select
      e.id as emp_id,
      e.full_name as emp_name,
      exists(
        select 1 from public.compensation c
        where c.employee_id = e.id
          and (c.base_salary > 0 or coalesce(c.daily_rate, 0) > 0)
      ) as has_comp,
      exists(
        select 1 from public.tax_profile t
        where t.employee_id = e.id
      ) as has_tax,
      exists(
        select 1 from public.bank_accounts b
        where b.employee_id = e.id
          and length(btrim(coalesce(b.account_no, ''))) > 0
      ) as has_bank
    from public.employees e
    where e.company_id = p_company_id
      and e.status = 'active'
  )
  select
    emp_id,
    emp_name,
    has_comp,
    has_tax,
    has_bank,
    (has_comp and has_tax and has_bank) as is_ready,
    array_remove(
      array[
        case when not has_comp then 'missing_compensation' else null end,
        case when not has_tax then 'missing_tax_profile' else null end,
        case when not has_bank then 'missing_bank_account' else null end
      ],
      null
    ) as issues
  from emp_checks;
end;
$$;

revoke execute on function public.get_payroll_readiness(uuid) from public, anon;
grant execute on function public.get_payroll_readiness(uuid) to authenticated;
