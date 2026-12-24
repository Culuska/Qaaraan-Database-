-- Qaaraan Database — Neon (Postgres) Schema
-- Run this once in the Neon SQL editor (or it runs automatically via /api/data on first load)

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  monthly_due NUMERIC DEFAULT 0,
  opening_balance NUMERIC DEFAULT 0,
  status TEXT DEFAULT 'active',
  accrued_months JSONB DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  member_id TEXT REFERENCES members(id) ON DELETE CASCADE,
  type TEXT NOT NULL,          -- 'due' | 'payment' | 'writeoff'
  amount NUMERIC NOT NULL,
  date TEXT NOT NULL,
  note TEXT,
  account TEXT
);
CREATE INDEX IF NOT EXISTS idx_transactions_member ON transactions(member_id);

CREATE TABLE IF NOT EXISTS disbursements (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  amount NUMERIC NOT NULL,
  date TEXT NOT NULL,
  recipient TEXT,
  shared_with TEXT,
  memo TEXT,
  account TEXT,
  payable_id TEXT,
  refunds JSONB DEFAULT '[]'
);
ALTER TABLE disbursements ADD COLUMN IF NOT EXISTS payable_id TEXT;
-- Money returned after the expense was paid out ([{id, date, amount,
-- account, note}, ...]) — the expense keeps its original amount, refunds
-- are tracked separately rather than editing it down.
ALTER TABLE disbursements ADD COLUMN IF NOT EXISTS refunds JSONB DEFAULT '[]';

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  role TEXT DEFAULT 'staff',
  permissions JSONB DEFAULT '{}',
  phone TEXT,
  email TEXT,
  failed_attempts INT DEFAULT 0,
  locked_at TEXT,
  session_version INT DEFAULT 0
);
-- phone/email: optional, used to automatically WhatsApp (via a tap-to-
-- send wa.me link) and/or email a person their new password when an
-- admin resets it. failed_attempts/locked_at: previously tracked only on
-- the in-memory app state and never actually saved here, so a lockout
-- silently reset on the next page load. session_version: bumped on every
-- password reset so a browser already signed in as that user is forced
-- back to login instead of staying signed in on the old password forever
-- (session restore only ever checked the username still existed).
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_attempts INT DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_at TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INT DEFAULT 0;

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  opening_balance NUMERIC DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payables (
  id TEXT PRIMARY KEY,
  vendor TEXT NOT NULL,
  amount NUMERIC NOT NULL,
  due_date TEXT,
  description TEXT,
  status TEXT DEFAULT 'unpaid',
  created_date TEXT,
  paid_date TEXT,
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  payments JSONB DEFAULT '[]',
  received_account TEXT,
  reimbursement_for TEXT
);
-- Partial-payment history ([{id, date, amount, type:"bank"|"thirdparty",
-- account, payerName, expectsReimbursement}, ...]) — a "thirdparty" entry
-- means someone paid the vendor directly on the organization's behalf,
-- outside its own bank/cash account, so it reduces what's owed without
-- any disbursement or account-balance effect.
ALTER TABLE payables ADD COLUMN IF NOT EXISTS payments JSONB DEFAULT '[]';
-- received_account: mirror of receivables.given_account — set only when
-- the bill represents a loan the organization actually took in as cash
-- right away (deposited into this account at creation), not an ordinary
-- bill with no immediate cash movement.
ALTER TABLE payables ADD COLUMN IF NOT EXISTS received_account TEXT;
-- reimbursement_for: set only on a payable auto-created because someone
-- paid another bill directly and expects to be paid back — points at
-- that original payable's id so it isn't double-counted as a new expense.
ALTER TABLE payables ADD COLUMN IF NOT EXISTS reimbursement_for TEXT;

-- Money the fund owes out TO a member (e.g. an approved loan/advance
-- request) is just a payable with member_id set instead of NULL — reuses
-- the same unpaid/paid + "pay it" -> disbursement flow. member_id is
-- ALTERed onto the existing table below (not just declared here) since
-- CREATE TABLE IF NOT EXISTS is a no-op against a table that already
-- exists in production.
ALTER TABLE payables ADD COLUMN IF NOT EXISTS member_id TEXT REFERENCES members(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS receivables (
  id TEXT PRIMARY KEY,
  member_id TEXT REFERENCES members(id) ON DELETE CASCADE,
  member_name TEXT,
  amount NUMERIC NOT NULL,
  due_date TEXT,
  description TEXT,
  status TEXT DEFAULT 'unpaid',
  created_date TEXT,
  paid_date TEXT,
  account TEXT,
  given_account TEXT,
  payments JSONB DEFAULT '[]'
);
ALTER TABLE receivables ADD COLUMN IF NOT EXISTS given_account TEXT;
-- Partial-payment history: [{id, date, amount, account}, ...]. A loan/
-- charge used to be all-or-nothing (status flips straight from unpaid to
-- paid for the full amount); this lets it be paid back in installments,
-- each one a real deposit into a real account, same as QuickBooks applying
-- a payment against an invoice's balance.
ALTER TABLE receivables ADD COLUMN IF NOT EXISTS payments JSONB DEFAULT '[]';

-- A member's requested amount that the fund owes them (payable) is
-- separate from what they might owe the fund beyond their regular
-- monthly dues (receivable) — see CLAUDE.md.

CREATE TABLE IF NOT EXISTS groups (
  group_name TEXT PRIMARY KEY,
  wakiil TEXT,
  member_names JSONB DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS password_reset_requests (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  requested_at TEXT,
  status TEXT DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS activity_log (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  actor TEXT,
  action TEXT,
  details TEXT,
  status TEXT
);

CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload JSONB NOT NULL,
  label TEXT,
  requested_by TEXT,
  requested_at TEXT,
  status TEXT DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Single-row version counter used for optimistic concurrency. Every save
-- is a full delete-and-reinsert of every table above (see CLAUDE.md's
-- known-gaps section) — with two browser tabs/devices open, whichever one
-- saves LAST silently wins and erases the other's changes, even if its
-- own data was older. api/data.js bumps this version atomically (inside
-- the same transaction as the save, after locking the row with
-- SELECT ... FOR UPDATE) and refuses to save when the frontend's
-- expectedVersion doesn't match what's actually in the database, instead
-- of blindly overwriting.
CREATE TABLE IF NOT EXISTS app_version (
  id INT PRIMARY KEY DEFAULT 1,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ DEFAULT now()
);
INSERT INTO app_version (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;
