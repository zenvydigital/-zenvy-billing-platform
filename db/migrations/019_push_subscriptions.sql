-- 019_push_subscriptions.sql — Pass 12 (#54 PWA + push notifications).
--
-- One row per browser/device that opted in to push alerts for a clinic.
-- The browser's push endpoint is globally unique (one device = one
-- endpoint), and the p256dh/auth keys are the encryption keys the
-- server needs to send that device a payload — they are opaque
-- browser material, never a password or credential. Deleting a clinic
-- removes its subscriptions with it. pg-mem compatible (plain DDL).

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id SERIAL PRIMARY KEY,
  clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  endpoint TEXT NOT NULL UNIQUE,
  keys JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
