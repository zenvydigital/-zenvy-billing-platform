-- 016_billing_fields.sql — Pass 8.3 billing screen data.
--
-- Stores what the subscription view and the Paddle webhook learn about a
-- clinic's billing: when it is next billed, the last 4 digits of the card
-- on file (last4 only — never full card data), and whether the
-- subscription is scheduled to cancel at the end of the current period.
-- pg-mem compatible (plain ALTER TABLE, no plpgsql).

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_next_billed_at TIMESTAMPTZ;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_payment_last4 TEXT;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS paddle_cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE;
