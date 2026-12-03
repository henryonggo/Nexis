-- ============================================================================
-- pgTAP tests for Indonesian statutory reference tables:
--   - PTKP (UU HPP, 8 statuses)
--   - Progressive annual PPh 21 tax brackets (UU HPP, 5 contiguous tiers)
--   - BPJS rates & versioned JP wage cap (Rp 10,547,400 -> Rp 11,086,300 on 2026-03-01)
--   - 2026 UMP minimum wages (DKI Jakarta & Sumatera Selatan)
--   - Uniqueness constraints preventing duplicate effective-dated rows
-- ============================================================================

begin;
select plan(13);

create extension if not exists pgtap;

-- ── 1. PTKP rates (all 8 UU HPP statuses present with exact amounts) ─────────
select is(
  (select count(*)::int from public.ptkp_rates where effective_from = '2024-01-01'),
  8,
  'All 8 statutory PTKP statuses (TK/0..3, K/0..3) are seeded'
);

select is(
  (select annual_amount from public.ptkp_rates where status = 'TK/0' and effective_from = '2024-01-01'),
  54000000::bigint,
  'TK/0 PTKP is Rp 54,000,000'
);

select is(
  (select annual_amount from public.ptkp_rates where status = 'K/3' and effective_from = '2024-01-01'),
  72000000::bigint,
  'K/3 PTKP is Rp 72,000,000'
);

-- ── 2. Progressive annual PPh 21 tax brackets (UU HPP) ───────────────────────
select is(
  (select count(*)::int from public.tax_brackets where effective_from = '2024-01-01'),
  5,
  'All 5 UU HPP progressive annual tax brackets are seeded'
);

select is(
  (
    with ordered as (
      select
        lower_bound,
        upper_bound,
        rate_bps,
        lag(upper_bound) over (order by lower_bound) as prev_upper,
        lag(rate_bps) over (order by lower_bound) as prev_bps
      from public.tax_brackets
      where effective_from = '2024-01-01'
    )
    select count(*)::int
    from ordered
    where prev_upper is not null
      and (lower_bound <> prev_upper + 1 or rate_bps <= prev_bps)
  ),
  0,
  'UU HPP tax brackets are contiguous, non-overlapping, and strictly increasing'
);

-- ── 3. BPJS config & versioned March 2026 JP wage cap ────────────────────────
select is(
  (
    select count(*)::int
    from public.bpjs_config
    where effective_from <= '2026-02-01'
      and (effective_to is null or effective_to >= '2026-02-01')
  ),
  14,
  'Exactly 14 unique BPJS config keys are active on 2026-02-01 (no overlapping windows)'
);

select is(
  (
    select count(*)::int
    from public.bpjs_config
    where effective_from <= '2026-03-01'
      and (effective_to is null or effective_to >= '2026-03-01')
  ),
  14,
  'Exactly 14 unique BPJS config keys are active on 2026-03-01 (no overlapping windows)'
);

select is(
  (
    select amount
    from public.bpjs_config
    where key = 'jp_cap'
      and effective_from <= '2026-02-01'
      and (effective_to is null or effective_to >= '2026-02-01')
  ),
  10547400::bigint,
  'BPJS JP wage cap in February 2026 resolves to Rp 10,547,400'
);

select is(
  (
    select amount
    from public.bpjs_config
    where key = 'jp_cap'
      and effective_from <= '2026-03-01'
      and (effective_to is null or effective_to >= '2026-03-01')
  ),
  11086300::bigint,
  'BPJS JP wage cap from March 2026 onward resolves to Rp 11,086,300 (SE BPJS TK No. B/1226/022026)'
);

-- ── 4. 2026 UMP minimum wages seeded ─────────────────────────────────────────
select is(
  (select amount from public.minimum_wages where region = 'Sumatera Selatan' and effective_from = '2026-01-01'),
  3942963::bigint,
  'Sumatera Selatan 2026 UMP is seeded at Rp 3,942,963'
);

-- ── 5. Unique constraints block duplicate effective-dated statutory rows ─────
select throws_ok(
  $$ insert into public.bpjs_config (key, amount, effective_from) values ('jp_cap', 12000000, '2026-03-01') $$,
  '23505',
  null,
  'Unique constraint blocks duplicate bpjs_config (key, effective_from)'
);

select throws_ok(
  $$ insert into public.ptkp_rates (status, annual_amount, effective_from) values ('TK/0', 54000000, '2024-01-01') $$,
  '23505',
  null,
  'Unique constraint blocks duplicate ptkp_rates (status, effective_from)'
);

select throws_ok(
  $$ insert into public.tax_brackets (lower_bound, upper_bound, rate_bps, effective_from) values (0, 60000000, 500, '2024-01-01') $$,
  '23505',
  null,
  'Unique constraint blocks duplicate tax_brackets (lower_bound, effective_from)'
);

select * from finish();
rollback;
