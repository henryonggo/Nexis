-- ============================================================================
-- Nexis — Version 2026 BPJS Jaminan Pensiun (JP) wage ceiling (Rp 11,086,300
--         effective 2026-03-01 per SE BPJS Ketenagakerjaan No. B/1226/022026)
--         and add uniqueness guards on statutory reference tables.
-- ============================================================================

-- ── 1. Close prior jp_cap (Rp 10,547,400) on 2026-02-28 on seeded DBs ────────
update public.bpjs_config
set effective_to = '2026-02-28'::date
where key = 'jp_cap'
  and amount = 10547400
  and effective_from = '2024-01-01'::date
  and effective_to is null;

-- ── 2. Insert March 2026 jp_cap (Rp 11,086,300) on seeded DBs ────────────────
-- Guarded on existing bpjs_config rows so bare/unseeded test DBs stay empty
-- until seed.sql runs, while live/staging DBs pick up the new ceiling immediately.
insert into public.bpjs_config (key, rate_bps, amount, effective_from)
select 'jp_cap', null, 11086300, '2026-03-01'::date
where exists (select 1 from public.bpjs_config where key = 'kes_employee')
  and not exists (
    select 1 from public.bpjs_config
    where key = 'jp_cap' and effective_from = '2026-03-01'::date
  );

-- ── 3. Prevent duplicate effective-dated statutory rows in the future ────────
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'bpjs_config_key_effective_uniq'
      and conrelid = 'public.bpjs_config'::regclass
  ) then
    alter table public.bpjs_config
      add constraint bpjs_config_key_effective_uniq
      unique (key, effective_from);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'ptkp_rates_status_effective_uniq'
      and conrelid = 'public.ptkp_rates'::regclass
  ) then
    alter table public.ptkp_rates
      add constraint ptkp_rates_status_effective_uniq
      unique (status, effective_from);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'tax_brackets_lower_effective_uniq'
      and conrelid = 'public.tax_brackets'::regclass
  ) then
    alter table public.tax_brackets
      add constraint tax_brackets_lower_effective_uniq
      unique (lower_bound, effective_from);
  end if;
end $$;
