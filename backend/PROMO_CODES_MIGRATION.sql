-- Comp-access codes the business owner can hand out by hand (e.g. to
-- agronomists) for a free month, separate from any App Store/Play launch
-- offer. Redeeming one calls RevenueCat's "grant a promotional entitlement"
-- API, so it's a real, revocable entitlement grant that just expires on its
-- own rather than a window this app has to track and enforce itself.
--
-- Run this once in the Supabase SQL editor.
create table if not exists promo_codes (
  code text primary key,
  duration_days integer not null default 30,
  -- null = unlimited redemptions; set a number to cap how many different
  -- people can redeem this one code.
  max_redemptions integer,
  redemption_count integer not null default 0,
  active boolean not null default true,
  note text,
  created_at timestamptz not null default now()
);

create table if not exists promo_code_redemptions (
  id uuid primary key default gen_random_uuid(),
  code text not null references promo_codes(code),
  user_id uuid not null,
  redeemed_at timestamptz not null default now(),
  unique (code, user_id)
);

-- Only the backend's service-role key touches these tables (see
-- backend/routes/promo.py) — enabling RLS with no policies means the
-- anon/publishable key the app otherwise uses can't read or write them at
-- all.
alter table promo_codes enable row level security;
alter table promo_code_redemptions enable row level security;
