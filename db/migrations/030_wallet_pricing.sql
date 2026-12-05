-- 030_wallet_pricing.sql — Prepaid Claim Wallet + 3-Tier Pricing (Pass 19).
--
-- The owner's final pricing (5 Dec 2026) — this SUPERSEDES the single
-- $500/month plan and the $0.40 flat per-claim rate. There is NO $0.40
-- flat rate anywhere: the wallet is for OVERAGE claims ONLY, and the
-- clinic's tier sets its included allowance + overage rate.
--
--   Core Clinic       $500/month   1,000 claims/mo included, overage $0.45
--   Growth Clinic     $799/month   2,500 claims/mo included, overage $0.35
--   Enterprise/Agency $1,199/month 5,000 claims/mo included, overage $0.25
-- Annual prepay is 10x monthly ("Pay Annually & Get 2 Months Free"):
--   Core $5,000/yr, Growth $7,990/yr, Enterprise $11,990/yr.
-- $0 setup fee on every tier.
--
-- Zero-loss rule: per-claim costs are NEVER paid out of the owner's
-- pocket. A clinic prepays into its wallet ($50 or $100 bulk top-ups
-- only, so the $0.50 + 5% gateway fee is paid once per top-up, never
-- on a micro-claim). A claim submitted BEYOND the tier's included
-- allowance deducts that tier's overage rate from the wallet BEFORE
-- the Stedi call; if the wallet cannot cover it, the submit is refused
-- with 402 and Stedi is never called (no Stedi credit is burned). If
-- Stedi rejects the file, the deducted overage is REFUNDED — a
-- rejected claim never costs the clinic money or allowance.
-- BYOK (billing_mode 'byok'): the clinic uses its OWN Stedi API key
-- and Stedi bills them directly — no wallet deduction at all.
--
-- Payment-method incentive: ACH Bank Transfer is the default
-- (0% extra fee); a 4.5% Card Convenience Fee applies when the clinic
-- pays by Credit/Debit Card, so the ~5% gateway fee is covered by the
-- clinic, not Zenvy's margin.
--
-- Plan changes: changing plan resets NOTHING (the monthly counter
-- keeps counting). The new tier's included allowance applies from the
-- NEXT month — the change is stored as a pending plan (pending_plan /
-- pending_billing_period / pending_plan_month) and applied by the
-- monthly rollover (src/wallet.js resetMonthlyUsageIfNeeded). The
-- current month keeps the old tier's allowance.
--
-- Top-ups: there is NO Paddle one-time charge helper in this codebase
-- (src/paddle.js has no charge-a-saved-card call — only the API client,
-- last4 lookup, portal sessions, and cancel). So a top-up is recorded
-- as a PENDING wallet transaction and the balance is NOT credited
-- until the charge is actually made. Nothing here pretends a charge
-- happened. The Paddle one-time charge wiring is a follow-up; see
-- WALLET-PRICING.md. (The same honesty rule applies to auto-reload:
-- with no charge helper, an auto-reload attempt is recorded as
-- 'auto_reload_failed' and never throws inside the submit path.)

-- Plans config (the single source of truth for tiers; src/wallet.js
-- mirrors it as a constant so the frontend and tests never hardcode
-- a price or an overage rate).
CREATE TABLE IF NOT EXISTS plans (
  code TEXT PRIMARY KEY CHECK (code IN ('core', 'growth', 'enterprise')),
  name TEXT NOT NULL,
  monthly_price_cents INT NOT NULL CHECK (monthly_price_cents > 0),
  annual_price_cents INT NOT NULL CHECK (annual_price_cents > 0),
  included_claims INT NOT NULL CHECK (included_claims > 0),
  overage_rate_cents INT NOT NULL CHECK (overage_rate_cents > 0)
);
INSERT INTO plans (code, name, monthly_price_cents, annual_price_cents, included_claims, overage_rate_cents)
VALUES
  ('core', 'Core Clinic', 50000, 500000, 1000, 45),
  ('growth', 'Growth Clinic', 79900, 799000, 2500, 35),
  ('enterprise', 'Enterprise / Billing Agency', 119900, 1199000, 5000, 25)
ON CONFLICT (code) DO NOTHING;

-- One wallet per clinic. The balance is in cents; it only ever grows
-- by a COMPLETED top-up (or a refund) and shrinks by an overage
-- deduction. A pending top-up does not move the balance.
CREATE TABLE IF NOT EXISTS claim_wallets (
  id SERIAL PRIMARY KEY,
  clinic_id INT NOT NULL UNIQUE REFERENCES clinics(id) ON DELETE CASCADE,
  balance_cents INT NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  auto_reload_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  auto_reload_amount_cents INT NOT NULL DEFAULT 5000 CHECK (auto_reload_amount_cents IN (5000, 10000)),
  auto_reload_threshold_cents INT NOT NULL DEFAULT 1000 CHECK (auto_reload_threshold_cents > 0),
  paddle_customer_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every wallet movement, append-only. amount_cents is positive for a
-- credit (top-up, refund) and negative for a debit (claim deduction).
-- balance_after_cents is the wallet balance after this row — the audit
-- trail for "where did the money go". status: 'completed' moves money;
-- 'pending' is a top-up whose charge has not been made yet (balance
-- NOT credited); 'failed' is an auto-reload attempt that could not
-- charge (no Paddle one-time charge helper yet).
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id SERIAL PRIMARY KEY,
  wallet_id INT NOT NULL REFERENCES claim_wallets(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('top_up', 'claim_deduction', 'auto_reload', 'auto_reload_failed', 'refund', 'adjustment')),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'pending', 'failed')),
  amount_cents INT NOT NULL,
  claim_id INT REFERENCES claims(id) ON DELETE SET NULL,
  balance_after_cents INT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_wallet_created
  ON wallet_transactions (wallet_id, created_at DESC);

-- The clinic's tier + billing mode + monthly claim counter.
-- plan/billing_mode/billing_period are the CURRENT values; a plan
-- change is stored as pending_* and applied by the monthly rollover
-- (see the header comment). claims_month is 'YYYY-MM' (UTC) — the
-- month the counter belongs to; when the month rolls over, the
-- counter resets to 0 and the pending plan (if any) becomes current.
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'core'
  CHECK (plan IN ('core', 'growth', 'enterprise'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS billing_mode TEXT NOT NULL DEFAULT 'wallet'
  CHECK (billing_mode IN ('wallet', 'byok'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS billing_period TEXT NOT NULL DEFAULT 'monthly'
  CHECK (billing_period IN ('monthly', 'annual'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS claims_used_this_month INT NOT NULL DEFAULT 0
  CHECK (claims_used_this_month >= 0);
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS claims_month TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pending_plan TEXT
  CHECK (pending_plan IS NULL OR pending_plan IN ('core', 'growth', 'enterprise'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pending_billing_period TEXT
  CHECK (pending_billing_period IS NULL OR pending_billing_period IN ('monthly', 'annual'));
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pending_plan_month TEXT;
