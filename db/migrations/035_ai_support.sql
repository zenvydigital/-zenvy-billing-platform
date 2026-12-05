-- 035_ai_support.sql — AI Support Assistant (Pass 23).
--
-- The Zenvy Agent chat is LOCKED DOWN to read-only / zero-task: the
-- chat backend (src/support-chat.js + src/support-knowledge.js +
-- src/routes/support-public.js) may ONLY call the LLM and read the
-- knowledge base below. It never submits a Stedi claim, never
-- deducts/refunds a wallet balance, never extends a test pass, never
-- modifies patient data, and never changes account settings — the
-- zero-task guarantee is enforced by a test that greps those files
-- for every mutation function name (see test/pass23-ai-support.test.js).
--
--   * ai_knowledge — the CLOSED knowledge base. The assistant answers
--     ONLY from active rows here (plus the clinic's own read-only
--     data for denials/AR/authorizations). Outside both, it replies
--     with the exact fallback phrase: "I don't have the exact answer
--     to that—let me connect you with our live support specialist."
--     Rows are seeded below from VERIFIED facts only: the 8 ABA CPT
--     codes + 3 modifiers (migration 031 seed), the 3-tier pricing
--     (Pass 19), the 1–3 day test-pass policy (Pass 18), the 3-step
--     Magic NPI signup + Go-Live checklist (Pass 22), and the Stedi
--     onboarding steps (Pass 17/21). The internal $0.30 Stedi
--     wholesale cost is NEVER in the knowledge base (clinics must
--     never see it). Title is UNIQUE so re-runs never duplicate rows.
--   * ai_chat_logs — every support conversation, one row per chat
--     session (clinic_id NULL for Website 1 visitors). messages is
--     a JSON array of { role: 'user' | 'agent', text, at }.
--     A message that trips the PHI guard is stored REDACTED
--     ('[message removed — possible personal information]'), never
--     with the raw text — an SSN must never land in the database.
--   * ai_support_tickets — human-escalation tickets. The permanent
--     "Talk to Human Support" button creates one with priority
--     'high' and the chat summary attached. Super Admin resolves
--     them from the AI Knowledge & Chat Logs panel.
--   * ai_settings — the kill switch. Key 'widget_enabled' ('true' /
--     'false'): when 'false' the widget is hidden everywhere (the
--     in-app FAB + chat card and the Website 1 widget) and the chat
--     endpoints refuse with 503. No auto-opening, no proactive
--     popups, no "Need help?" interruptions — the user opens the
--     widget only when they want help, and Super Admin is notified
--     ONLY for escalations, never for every chat.

CREATE TABLE IF NOT EXISTS ai_knowledge (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('howto', 'cpt', 'stedi', 'pricing', 'policy')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by INT REFERENCES users (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_chat_logs (
  id SERIAL PRIMARY KEY,
  clinic_id INT REFERENCES clinics (id),
  user_id INT REFERENCES users (id),
  session_id TEXT NOT NULL,
  messages JSONB NOT NULL DEFAULT '[]',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  escalated BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_ai_chat_logs_session ON ai_chat_logs (clinic_id, session_id);
CREATE INDEX IF NOT EXISTS idx_ai_chat_logs_started ON ai_chat_logs (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_chat_logs_escalated ON ai_chat_logs (escalated, started_at DESC);

CREATE TABLE IF NOT EXISTS ai_support_tickets (
  id SERIAL PRIMARY KEY,
  clinic_id INT REFERENCES clinics (id),
  user_id INT REFERENCES users (id),
  chat_log_id INT REFERENCES ai_chat_logs (id),
  summary TEXT NOT NULL,
  contact_name TEXT,
  contact_email TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved')),
  priority TEXT NOT NULL DEFAULT 'high' CHECK (priority IN ('low', 'normal', 'high')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ai_support_tickets_status ON ai_support_tickets (status, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO ai_settings (key, value) VALUES ('widget_enabled', 'true')
ON CONFLICT (key) DO NOTHING;

-- Seed: verified facts only. No invented price, code, rate or policy.
-- The $0.30 Stedi wholesale cost is internal and is NOT seeded here.
INSERT INTO ai_knowledge (title, content, category) VALUES
  ('How much does Zenvy cost?',
   'Zenvy has three monthly plans, month-to-month, no setup fee. Core Clinic is $500/month and includes 1,000 electronic claims a month; extra claims are $0.45 each. Growth Clinic is $799/month and includes 2,500 claims a month; extra claims are $0.35 each, and it adds the AI Denial Appeal Generator plus unlimited RBT and BCBA staff logins. Enterprise / Billing Agency is $1,199/month and includes 5,000 claims a month; extra claims are $0.25 each, and it adds a multi-clinic dashboard, dedicated onboarding, and the bring-your-own-Stedi-key option. Pay annually and get 2 months free: $5,000 a year instead of $6,000. There is a $0 setup fee.',
   'pricing'),
  ('What is the Prepaid Claim Wallet?',
   'The Prepaid Claim Wallet pays for claims above your plan''s monthly included amount — nothing else. Top up only $50 or $100 at a time. Pay by ACH bank transfer with no extra fee, or by credit or debit card with a 6.2% convenience fee. Turn on auto-reload and the wallet tops itself up when the balance falls below $10. If the balance hits $0 and auto-reload is off or fails, claim submissions pause — you can still view patients and add new ones. With the bring-your-own-Stedi-key option (BYOK), you enter your own Stedi API key and Stedi bills you directly, so nothing is deducted from the wallet.',
   'pricing'),
  ('How does the 1-to-3-day test pass work?',
   'There is no standard free trial. A clinic can request a strict 1-day (24 hours) or 3-day (72 hours) limited test pass. The steps are: request the pass, the Zenvy Super Admin approves it for 24 or 72 hours, and the clinic uses the full platform with pre-loaded sample ABA data. When the pass expires it locks itself automatically — the clinic keeps read-only access to its data and upgrades to the paid plan to continue. To go live, the clinic signs the HIPAA BAA and Terms, attaches a monthly plan and a credit card, and tops up the Prepaid Claim Wallet.',
   'policy'),
  ('How do I sign up? (Magic NPI signup)',
   'Signing up takes three steps and starts with four fields only: your 10-digit US NPI, your work email, your phone, and whether you want a 1-day or 3-day evaluation pass (3 days is the default). Step 1: enter the NPI — Zenvy looks it up in the official NPI registry and fills in your clinic name, practice address, city and state, and taxonomy automatically. An invalid, inactive or not-found NPI stops signup immediately. A free personal email (Gmail, Yahoo and similar) is accepted but flagged for manual Super Admin verification. Step 2: enter the 6-digit code emailed to you — the code expires in 10 minutes. Once it verifies, your 24-hour or 72-hour pass starts immediately and the pre-loaded ABA demo environment appears: 5 sample patients, sample authorizations for CPT 97153 and 97155, and 3 sample claims, all clearly marked as demo data with a 1-click clear. Step 3: press "Go Live & Submit Real Claims" in the banner and complete the three-part checklist: sign the HIPAA BAA and Terms, attach your monthly plan and credit card, and top up the Prepaid Claim Wallet with $50 or $100.',
   'howto'),
  ('How do I go live and submit real claims?',
   'Press "Go Live & Submit Real Claims" in the countdown banner and complete all three checklist items: (1) sign the digital HIPAA BAA and Terms of Service — one click, timestamped and logged; (2) choose your monthly plan (Core $500, Growth $799, or Enterprise $1,199) and attach your clinic credit card; (3) top up the Prepaid Claim Wallet with $50 or $100. Live Stedi billing unlocks only when all three are done, your clinic''s NPI is verified, and your subscription is paid. During a test pass, live Stedi submissions are strictly disabled — only simulated sandbox claims run.',
   'howto'),
  ('Why is live Stedi locked?',
   'Live Stedi billing stays locked until three gates are all complete: (1) your clinic''s NPI is verified against the official NPI registry (or manually approved by the Zenvy Super Admin); (2) your subscription is paid and your Prepaid Claim Wallet balance is above $0; (3) you have digitally signed the HIPAA BAA and Terms. The Super Admin can tell you exactly which gate is still missing. Sandbox Stedi stays open during a test pass for simulated claims — no real claim and no real money moves there.',
   'stedi'),
  ('What is Stedi onboarding?',
   'Stedi is the clearinghouse Zenvy uses to submit claims electronically to US payers. There are two modes. Sandbox (test mode) is for evaluation: you can search payers and run simulated claims, but no real claim is submitted. Production (live mode) needs your clinic''s own Stedi account and production API key, plus per-payer enrollment — most payers enroll the same day for claims and eligibility, while ERA (electronic remittance advice) enrollment typically takes 2 to 4 weeks. ERA enrollment is exclusive: enrolling moves your ERAs to Stedi from your old clearinghouse, one clearinghouse at a time. Stedi covers 3,500+ US payers. Your clinic is solely legally responsible for the accuracy of its medical claims.',
   'stedi'),
  ('How do I submit a claim through Stedi?',
   'First make sure the claim is clean: run the claim scrubber and fix every error, and make sure the session note is signed — "No Signed Note = No Bill" blocks submission without one. Then open the claim in the Claims tab and press "Submit via Stedi". Zenvy builds the 837P claim file and sends it to Stedi, which routes it to the payer and returns a 277CA acknowledgement. If Stedi refuses the file, the exact reason is shown in the app and written to the audit log, and the claim stays "ready" so you can fix it and resubmit. Check the claim''s status any time with the Stedi status check, and fetch ERAs from the ERA tab.',
   'howto'),
  ('What are the ABA CPT codes 97151–97158?',
   '97151: Behavior identification assessment, face-to-face with patient and/or guardian(s), each 15 minutes — billed by BCBA or BCaBA. 97152: Behavior identification-supporting assessment, each 15 minutes, an add-on to 97151 — BCBA or BCaBA. 97153: Adaptive behavior treatment by protocol, administered by technician, face-to-face with one patient, each 15 minutes — RBT, BCBA or BCaBA, with BCBA supervision required. 97154: Group adaptive behavior treatment by protocol, face-to-face with two or more patients, each 15 minutes — RBT, BCBA or BCaBA, with BCBA supervision required. 97155: Adaptive behavior treatment with protocol modification, face-to-face with one patient, each 15 minutes — BCBA only. 97156: Family adaptive behavior treatment guidance, face-to-face with guardian(s) or caregiver(s), each 15 minutes — RBT, BCBA or BCaBA. 97157: Multiple-family group adaptive behavior treatment guidance, face-to-face with multiple sets of guardians or caregivers, each 15 minutes — BCBA or BCaBA. 97158: Group adaptive behavior treatment with protocol modification, face-to-face with multiple patients, each 15 minutes — BCBA only. One unit always equals 15 minutes, so hours times 4 equals units.',
   'cpt'),
  ('Which modifiers do I use — HN, HO, U7?',
   'HN means the rendering provider holds a bachelor''s degree — use it for RBT and BCaBA rendering providers. HO means the rendering provider holds a master''s degree — use it for BCBA rendering providers. U7 means Medicaid — add it for Medicaid payers. The CPT reference in the app suggests the right modifier for each code and role, and the claim scrubber flags a wrong role for a code as a hard error: for example, an RBT cannot bill 97155 or 97158, which are BCBA-only.',
   'cpt'),
  ('How do units work? (15-minute units)',
   'One unit equals 15 minutes of ABA therapy, so hours times 4 equals units. Authorizations carry a total number of approved units, and the app tracks how many are used: at 80% used you get a warning, and at 90% used an urgent alert to renew before the units run out. Sessions need a start time, end time, therapist, and provider role (RBT, BCaBA or BCBA). Sessions for 97153 and 97154 need a supervising BCBA recorded, meeting the 5% BCBA supervision standard. The "No Signed Note = No Bill" lock blocks billing a session whose note is not signed, and two sessions for the same therapist at overlapping times on the same day cannot both be billed.',
   'cpt'),
  ('How do authorizations work?',
   'Each authorization records the payer, the CPT codes it covers, the total approved units, and the start and end dates. The app tracks units used against the total and warns at 80% used and urgently at 90% used, so you can renew before the units run out. Authorizations also warn 30, 14 and 7 days before they expire. Never bill past an authorization''s end date, and never bill more units than it approves — the claim scrubber blocks claims with an expired authorization.',
   'howto'),
  ('How do I appeal a denial?',
   'Open the denied claim in the Claims tab and press "Download appeal PDF". Zenvy builds a one-click appeal letter on your clinic letterhead with the denial code and reason — patient initials only, never a full name or date of birth — plus a supporting paragraph. Review the letter, then send it to the payer yourself through their portal or fax. Appeal drafts stay drafts until you review and file them. The 55 appeal templates in the Appeals tab cover the common denial codes, and the AI Denial Appeal Generator (Growth plan and above) drafts the supporting text.',
   'howto'),
  ('How do I add a patient and create a claim?',
   'Add the patient in the Patients tab with their initials, date of birth, payer and member ID — full names stay inside your clinic''s own systems. Add an authorization for the patient with the approved CPT codes and units. Record sessions (date, start and end time, therapist, role, and a signed note). Convert a session to a claim from the Sessions tab, or create a claim directly in the Claims tab — the app converts hours to 15-minute units automatically. Scrub the claim to catch errors, then submit it through Stedi. Track the payer decision, post the ERA when it arrives, and follow up on denials and AR oldest first.',
   'howto'),
  ('How do I top up my claim wallet?',
   'Open the Subscribe tab and find the wallet section. Press "Top Up $50" or "Top Up $100" — those are the only two amounts. Choose ACH bank transfer (no extra fee, recommended) or credit or debit card (6.2% convenience fee). The top-up amount is credited to the wallet in full; the card fee is charged on top. Turn on auto-reload to top up automatically when the balance falls below $10. If the balance hits $0 and auto-reload is off or fails, claim submissions pause until you top up again.',
   'howto'),
  ('Is Zenvy HIPAA compliant?',
   'Zenvy is built for HIPAA: patient data is shown by initials only, clinic data is isolated per clinic, every login, patient-record access and claim submission is written to an append-only audit log, vendor credentials are encrypted, and clinics sign a digital HIPAA Business Associate Agreement before live billing. The owner has completed HIPAA Compliance Training (certificate HIPAA-0159172, issued 7 November 2026, expires 7 November 2027). Zenvy never claims to be "HIPAA Certified" — no software company can certify itself that way. Never paste patient names, Social Security numbers or dates of birth into the support chat.',
   'policy')
ON CONFLICT (title) DO NOTHING;
