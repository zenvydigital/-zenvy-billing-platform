# Prepaid Claim Wallet + 3-Tier Pricing (Pass 19)

The clinic never pays per-claim costs out of Zenvy's pocket. Every
claim submitted beyond a tier's included allowance is paid for by the
clinic, in advance, from its own Prepaid Claim Wallet. Included claims
are free. A rejected claim never costs the clinic anything.

## The three tiers

| Plan | Monthly | Annual (2 months free) | Included claims / month | Overage per extra claim |
| --- | --- | --- | --- | --- |
| **Core Clinic** | $500/month | $5,000/year | 1,000 | $0.45 |
| **Growth Clinic** | $799/month | $7,990/year | 2,500 | $0.35 |
| **Enterprise / Billing Agency** | $1,199/month | $11,990/year | 5,000 | $0.25 |

- **$0 setup fee** on every tier.
- There is **NO $0.40 flat per-claim rate** anywhere — the earlier
  $0.40 figure was superseded by these tier overage rates.
- Growth adds the AI Denial Appeal Generator + unlimited RBT/BCBA
  staff logins. Enterprise adds the Multi-Clinic Dashboard +
  Dedicated Onboarding + the BYOK option.
- Zenvy's Stedi wholesale cost is ~$0.30/claim, so every overage
  claim is covered by the wallet deduction with margin left over.
  (Core: 1,000 included claims cost Zenvy ~$220 against $500 — the
  included allowance is priced into the monthly fee.)

## How the wallet works

- **Top-ups are $50 or $100 only** (never a micro top-up). The
  gateway fee ($0.50 + ~5%) is paid once per top-up, never on a
  single claim.
- **ACH Bank Transfer is the default (0% extra fee)** and is
  recommended at checkout and at top-up. A **Credit/Debit Card
  pays a 4.5% convenience fee** ($2.25 on a $50 top-up, $4.50 on
  $100) — the fee is charged to the clinic, not absorbed by Zenvy.
- **Auto-Reload:** a toggle in Billing Settings. When it is on and
  the balance drops below **$10**, the saved card is charged for
  the reload amount ($50 or $100) so submissions never stop mid-day.
- **Lock:** if the balance hits **$0** and auto-reload is off (or
  fails), claim submissions **PAUSE** until the clinic tops up.
  Only submissions are blocked — the clinic can still view its
  data, add patients, and do everything else.
- **Included claims are free.** The monthly counter
  (`claims_used_this_month`) counts every submitted claim; only
  the claims beyond the tier's included allowance deduct the
  tier's overage rate. The charge is **incremental** — a clinic
  already 1 claim over its allowance pays $0.45 for its next
  claim, never $0.90 (the already-paid overage is not billed
  again).
- **The counter resets on the 1st of each month** (UTC,
  `claims_month` = `YYYY-MM`). A plan change never resets the
  counter mid-month.

## Plan changes

Changing tier or billing period is recorded as **PENDING** and
applies from the **next month** — the current month keeps its
allowance and the counter is not reset. (The Paddle prices for
Growth ($799) and Enterprise ($1,199) do not exist yet in the
Paddle catalogue — only the $500 Core price. The plan is recorded
in the DB; wiring the Paddle billing for the new tiers is a
follow-up. The subscription charge itself still goes through
Paddle at the current price until then.)

## BYOK (Bring Your Own Key)

An optional mode for large clinics. The clinic saves its own
Stedi API key in My Connections (Stedi), then switches billing
mode to BYOK. Stedi bills **them** directly and **no wallet
deduction happens for their claims** — the usage counter is not
consumed either. Switching to BYOK requires a Stedi key already
saved, or the clinic would switch to a mode with no key to
submit with. The default is the wallet (Zenvy's master Stedi key,
funded by clinic top-ups).

## Zero-loss guarantee (the submit hook)

In `src/routes/stedi.js`, **before** `submitRawX12` is called:

1. BYOK clinics skip the wallet entirely.
2. Otherwise the overage is charged first
   (`chargeOverageForSubmit` in `src/wallet.js`). Included claims
   deduct nothing; only overage deducts, atomically (a conditional
   UPDATE — concurrent submits cannot double-spend the same cents).
3. If the wallet cannot cover the overage, the submit is refused
   with **402** and the exact message:
   > `Insufficient wallet balance — top up $50 or $100 to continue submitting claims.`
   **Stedi is never called** — no Stedi credit is burned.
4. If Stedi **rejects** the file (edit check) or the call **fails**,
   the deducted overage is **refunded in full** (a `refund`
   transaction) and the monthly counter is wound back. A rejected
   claim never costs the clinic money or allowance.
5. An expired Test Pass still gets the **402 test-pass message**
   — the wallet check runs only for live/paid clinics. The
   test-pass gate (`requireActiveSubscription` on the Stedi
   router) runs before the wallet hook, and is unchanged.

## Top-ups: the honest pending state

**There is NO Paddle one-time charge helper in this codebase**
(`src/paddle.js` has only the subscription API, the portal
session, and cancel-at-period-end — no charge-a-saved-card call).
So a top-up is recorded as a **PENDING** `top_up` transaction and
the balance is **NOT credited**. Nothing pretends a charge
happened: the response says `status: 'pending'` and the note
says the Paddle one-time charge is not wired yet. The charge
wiring (Paddle one-time charge against the saved card, then
marking the top-up `completed` and crediting the balance) is a
follow-up — it must be built before clinics can actually fund
their wallets from the UI. Until then, the balance can be
credited by the owner (or by the charge wiring once it lands).

The same applies to auto-reload: with no charge helper, a
reload attempt is recorded as an `auto_reload_failed` transaction
(once per wallet per 24h, so a low wallet does not spam the
ledger) and `maybeAutoReload` returns
`{ attempted: true, ok: false, reason: 'no Paddle one-time charge helper — top up manually' }`.
It never throws inside the submit path.

## Endpoints

All clinic routes are under `/api/clinics/:clinicId`, clinic-scoped.
Reads are open to any clinic member; writes need `requireWrite`
(viewers are read-only). The wallet router is **not** behind
`requireActiveSubscription` on purpose — the Subscribe tab (which
shows the wallet + plans) must load for unsubscribed clinics too.

| Method + path | What it does |
| --- | --- |
| `GET /wallet` | Balance, plan, included / used / remaining claims this month, overage rate, auto-reload settings, recent transactions, and all 3 plans (so the frontend never hardcodes a price or a rate). |
| `POST /wallet/topup` `{ amountCents: 5000 \| 10000, paymentMethod: 'ach' \| 'card' }` | Records a PENDING top-up. Validates the amount (only $50/$100) and computes the fee (4.5% card, 0% ACH). Balance NOT credited (see above). |
| `POST /wallet/auto-reload` `{ enabled, amountCents: 5000 \| 10000 }` | The Auto-Reload toggle + reload amount. |
| `POST /wallet/billing-mode` `{ mode: 'wallet' \| 'byok' }` | Wallet vs BYOK. BYOK needs Stedi credentials saved first (400 otherwise). |
| `POST /wallet/plan` `{ plan: 'core' \| 'growth' \| 'enterprise', billingPeriod: 'monthly' \| 'annual' }` | Records the plan change as PENDING (applies next month). |
| `GET /api/admin/wallets` | Platform owner only. Every clinic's balance + plan + usage + a low-balance flag, for the owner's oversight. |

## Frontend

The **Billing & Wallet** section lives in the Subscribe tab
(`renderSubscribe` in `public/app.js`, `walletSectionHtml`) — not
a new top-level tab. It shows the wallet balance (big,
tabular-nums), the current tier + included/used/remaining claims
with a progress bar, the overage rate, Top Up $50 / Top Up $100
(ACH default, 4.5% card fee shown), the Auto-Reload toggle +
amount, the Wallet/BYOK toggle, the 3-tier plan switcher (with the
annual toggle showing $5,000/$7,990/$11,990 per year), and a
recent-transactions table. All amounts are $ USD with
tabular-nums. It reuses the existing button/table/toast styles.
If the wallet endpoint is unavailable (migration 030 not run yet
on a deployment), the tab renders a short note instead of the
section — the Subscribe tab never breaks.

## Database (migration 030 — `db/migrations/030_wallet_pricing.sql`)

- `plans` — `code` (core/growth/enterprise), `name`,
  `monthly_price_cents`, `annual_price_cents`, `included_claims`,
  `overage_rate_cents`. Seeded: Core 50000/500000/1000/45,
  Growth 79900/799000/2500/35, Enterprise 119900/1199000/5000/25.
- `claim_wallets` — one row per clinic (`clinic_id` UNIQUE):
  `balance_cents` (≥ 0), `auto_reload_enabled`,
  `auto_reload_amount_cents` (5000/10000, default 5000),
  `auto_reload_threshold_cents` (default 1000 = $10),
  `paddle_customer_id`.
- `wallet_transactions` — append-only ledger: `type`
  (`top_up` / `claim_deduction` / `auto_reload` /
  `auto_reload_failed` / `refund` / `adjustment`),
  `amount_cents` (positive credit, negative debit), `claim_id`
  (nullable), `balance_after_cents`, `description`, `status`
  (`completed` / `pending` / `failed`). Indexed on
  `(wallet_id, created_at DESC)`.
- `clinics` — `plan` (core/growth/enterprise, default core),
  `billing_mode` (wallet/byok, default wallet),
  `billing_period` (monthly/annual, default monthly),
  `claims_used_this_month` (default 0),
  `claims_month` (`YYYY-MM`, the month the counter belongs to),
  `pending_plan` / `pending_billing_period` /
  `pending_plan_month` (a plan change, applied by the rollover).

## Tests

`test/pass19-wallet.test.js` — **95 checks**, all passing
(`node test/pass19-wallet.test.js`). Covers the seeded plans and
the migration, the wallet helpers (fees, validation, month
math), every endpoint (including the viewer-403 and the admin
403/401), `maybeAutoReload` (below/above $10, on/off, 24h
dedupe), the submit hook (1,000th claim free; 1,001st with an
empty wallet = 402 + Stedi not called; funded overage deducts
$0.45/$0.35/$0.25 per tier; a Stedi rejection refunds in full;
the incremental-overage guard — a claim submitted while already
over the allowance costs exactly one overage; BYOK skips the
wallet; an expired Test Pass still gets the test-pass 402), the
monthly rollover + pending-plan application, and the frontend
(vm renders of `walletSectionHtml` + `renderSubscribe`, including
the "never shows $0.40" check).
