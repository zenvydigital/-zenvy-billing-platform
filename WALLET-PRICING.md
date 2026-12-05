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
Paddle catalogue — only the $500 Core price. Create them with the
steps in "Paddle setup" below; the plan is recorded in the DB and
the Paddle billing for the new tier follows the manual setup. The
subscription charge itself still goes through Paddle at the
current price until then.)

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

## Paddle one-time charges (how top-ups and auto-reload are charged)

Top-ups and auto-reloads are charged with **`chargeSavedCard`**
(`src/paddle.js`) — a one-time Paddle transaction against the
clinic's **saved payment method**:

- **Endpoint:** `POST /transactions` (Paddle Billing API, verified
  against developer.paddle.com/build/transactions/create-transaction,
  2026-12-05). The body is `{ items: [{ price_id, quantity: 1 }],
  customer_id, collection_mode: 'automatic', currency_code: 'USD',
  custom_data: { kind: 'wallet_top_up', description } }`.
- **Why a price, not an amount:** Paddle transactions need a
  catalog price — there is no ad-hoc amount on the endpoint. So
  one **one-time price** (billing_cycle null) exists per chargeable
  total: $50.00, $52.25, $100.00, $104.50. The helper resolves the
  price from the total via the env vars `PADDLE_TOPUP_PRICE_5000`,
  `PADDLE_TOPUP_PRICE_5225`, `PADDLE_TOPUP_PRICE_10000`,
  `PADDLE_TOPUP_PRICE_10450` (see "Paddle setup" below). A total
  with no configured price **fails loudly** (`paddle_no_price`)
  instead of charging a wrong amount.
- **Never more than the requested total:** the helper buys exactly
  one unit of the price for that total, and nothing else. The
  one-time prices must be created **tax-inclusive** (see the setup
  steps) so Paddle never adds tax on top of the agreed total.
- **The fee flow:** the total charged is the top-up amount **plus**
  the card fee (4.5% by card, 0% ACH). The wallet is credited the
  **top-up amount only** — the fee is Paddle's cut, not wallet
  credit. A $50 card top-up charges $52.25 and credits $50.00.
- **Success:** Paddle returns status `completed` (or `paid`) and
  the transaction id. The wallet is credited and a `completed`
  `top_up` (or `auto_reload`) transaction is recorded with the
  Paddle transaction id in the description.
- **Declined card:** Paddle returns status `past_due`. The attempt
  is recorded as a `failed` transaction (the Paddle error in the
  description, for the owner's eyes only), **nothing is credited**,
  and the clinic gets a friendly **402**: *"Your card was declined
  — please check your payment method and try again."* Raw Paddle
  internals are never exposed to the clinic.
- **No saved card:** 400 — *"No card on file — attach a card in
  Billing Settings first, then top up your wallet."* Nothing is
  recorded (a validation error, not a charge attempt).
- **Configuration problem** (Paddle not configured, or the
  one-time price for this total not set up): **503** with the
  plain reason. A config problem is never misreported as a card
  decline.
- **Auto-reload** charges the saved card the same way (always the
  4.5% card fee — it charges the card on file) and **never throws**
  inside the submit path: a failure is recorded as
  `auto_reload_failed` (once per wallet per 24h) and the submit
  that triggered it is unaffected.
- **Crash window:** the charge happens before the credit. If the
  process died between the two, the clinic would have paid without
  a credit. Reconciliation: the Paddle dashboard shows the
  transaction (custom_data carries the description); the owner
  credits the wallet with an `adjustment` transaction. The
  `transaction.completed` webhook also fires for these charges and
  is a future reconciliation hook (not wired yet).

## Paddle setup (manual — do this in the Paddle dashboard)

The Growth/Enterprise tier prices and the one-time top-up prices do
not exist yet in the Paddle catalogue (only the $500 Core price).
Create them in the Paddle dashboard
(https://vendors.paddle.com, sign in with
Zenvydigitalofficial@gmail.com), then set the env vars in Vercel
(Settings → Environment Variables, Production + Preview) and
redeploy. No API key is needed for these steps — they are dashboard
clicks.

### 1. Growth + Enterprise tier prices (recurring)

The simplest setup is **one product, three prices** (the existing
product "Zenvy Digitals Billing Platform",
`pro_01m8vc6vhtt5t90fb6xhv1xtxq`, already carries the $500 Core
price `pri_01m8vc7jaa99zxdj0ah34cbq55`):

1. Catalog → Products → open **"Zenvy Digitals Billing Platform"**.
2. **Add price** → billing type **Recurring** → billing period
   **Monthly** → price **799.00** → currency **USD** → Save.
   This is the Growth price ($799/month). Note its price ID
   (`pri_...`).
3. **Add price** again → Recurring → Monthly → **1199.00** →
   currency **USD** → Save. This is the Enterprise price
   ($1,199/month). Note its price ID.
4. (Annual prepay is handled in the app — the $5,000/year
   "2 months free" is 10× the monthly price, charged through the
   same monthly price on an annual billing cycle; no separate
   annual price is needed for the first version.)

If separate products are preferred instead, the steps are the
same per tier: Catalog → Products → **Create product** → name
**"Zenvy Digitals Billing Platform — Growth"** (or "— Enterprise")
→ tax category **Standard** → Save → **Add price** → Recurring →
Monthly → **799.00** (or **1199.00**) → USD → Save.

### 2. One-time top-up prices (for the wallet charge wiring)

The wallet charge needs one one-time price per chargeable total
(the totals are fixed: $50/$100, or $52.25/$104.50 by card):

1. Catalog → Products → **Create product** → name
   **"Zenvy Claim Wallet Top-Up"** → tax category **Standard** →
   Save. Note the product ID.
2. On that product, **Add price** → billing type **One-time**
   (no billing period — `billing_cycle` null) → price **50.00** →
   currency **USD** → **tax: include tax in the price** (so the
   total charged never exceeds the agreed amount) → Save. Note
   the price ID → set Vercel env var
   **`PADDLE_TOPUP_PRICE_5000`** to it.
3. **Add price** again → One-time → **52.25** → USD → tax
   included → Save → set **`PADDLE_TOPUP_PRICE_5225`**.
4. **Add price** again → One-time → **100.00** → USD → tax
   included → Save → set **`PADDLE_TOPUP_PRICE_10000`**.
5. **Add price** again → One-time → **104.50** → USD → tax
   included → Save → set **`PADDLE_TOPUP_PRICE_10450`**.
6. Vercel → Settings → Environment Variables → add the four
   vars (Production + Preview) → **Redeploy**. Until all four are
   set, a top-up for a missing total returns 503 with the plain
   reason ("Paddle top-up price for $X is not configured") —
   nothing is charged and nothing is credited.

### 3. What already exists (reference)

- Product **"Zenvy Digitals Billing Platform"**,
  `pro_01m8vc6vhtt5t90fb6xhv1xtxq`, Active.
- Price **$500.00 USD/month recurring**,
  `pri_01m8vc7jaa99zxdj0ah34cbq55`, no trial.
- Paddle is **live** (`PADDLE_ENV=live`), approved, checkout
  verified on production. `PADDLE_API_KEY`,
  `PADDLE_WEBHOOK_SECRET`, `PADDLE_CLIENT_TOKEN` are already set
  in Vercel — do not touch them for this setup.

## Endpoints

All clinic routes are under `/api/clinics/:clinicId`, clinic-scoped.
Reads are open to any clinic member; writes need `requireWrite`
(viewers are read-only). The wallet router is **not** behind
`requireActiveSubscription` on purpose — the Subscribe tab (which
shows the wallet + plans) must load for unsubscribed clinics too.

| Method + path | What it does |
| --- | --- |
| `GET /wallet` | Balance, plan, included / used / remaining claims this month, overage rate, auto-reload settings, recent transactions, and all 3 plans (so the frontend never hardcodes a price or a rate). |
| `POST /wallet/topup` `{ amountCents: 5000 \| 10000, paymentMethod: 'ach' \| 'card' }` | Charges the saved card once via Paddle (POST /transactions, one-time price for the exact total) and credits the wallet the top-up amount only. Returns `status: 'completed'` + the Paddle transaction id. No saved card → 400; declined card → 402 (friendly message, nothing credited, the attempt is recorded); config problem → 503. |
| `POST /wallet/auto-reload` `{ enabled, amountCents: 5000 \| 10000 }` | The Auto-Reload toggle + reload amount. (The reload itself charges the saved card when the balance drops below $10 — see "Paddle one-time charges".) |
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

`test/pass19-wallet.test.js` — **93 checks**, all passing
(`node test/pass19-wallet.test.js`). Covers the seeded plans and
the migration, the wallet helpers (fees, validation, month
math), every endpoint (including the viewer-403 and the admin
403/401), `maybeAutoReload` (no saved card → a failed attempt is
recorded; at/above $10 → no attempt; off → no attempt; a second
call within 24h is deduped), the submit hook (1,000th claim free;
1,001st with an empty wallet = 402 + Stedi not called; funded
overage deducts $0.45/$0.35/$0.25 per tier; a Stedi rejection
refunds in full; the incremental-overage guard — a claim submitted
while already over the allowance costs exactly one overage; BYOK
skips the wallet; an expired Test Pass still gets the test-pass
402), the monthly rollover + pending-plan application, and the
frontend (vm renders of `walletSectionHtml` + `renderSubscribe`,
including the "never shows $0.40" check). The top-up success path
(a saved card + a mocked Paddle completing the charge) is covered
in `test/pass19-paddle.test.js`, not here — this file asserts the
no-saved-card 400 and the amount/method validation.

`test/pass19-paddle.test.js` — **40 checks**, all passing
(`node test/pass19-paddle.test.js`). Covers the Paddle one-time
charge wiring with a mocked Paddle API (no live calls): the
charge helper (correct endpoint + body, the price for the total,
`collection_mode: 'automatic'`; success returns the transaction
id + `completed` + the exact total; a `past_due` transaction
throws `paddle_payment_failed`; a Paddle API error throws
`paddle_api_error` with the detail preserved; a total with no
configured price throws `paddle_no_price`; no API key throws
`paddle_not_configured`; no customer id throws
`paddle_no_customer`; a bad amount throws), the top-up route
($50 ACH credits $50.00; $50 card charges $52.25 and credits
$50.00 only; $100 card charges $104.50 and credits $100.00;
$100 ACH charges $100.00; a declined card is a friendly 402
with nothing credited and a `failed` top_up recorded; no saved
card is 400; Paddle not configured is 503; $25 is still 400),
`maybeAutoReload` (a successful reload charges $52.25 and
credits $50.00; a declined reload returns ok:false, credits
nothing, records the failure, and does NOT throw; dedupe within
24h; no saved card; at/above $10 and off are not attempted),
and the submit integration (an overage submit that drops the
wallet below $10 with auto-reload ON reloads it $50 inside the
submit — the submit still succeeds and Stedi is called).
