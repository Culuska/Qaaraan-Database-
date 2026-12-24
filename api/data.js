// Vercel serverless function backing GET/POST /api/data.
//
// The frontend (index.html) treats this endpoint as a single JSON-blob
// store: GET returns {value: <json string>}, POST accepts {value: <json
// string>} and expects the whole app state to be persisted. Underneath,
// this file stores that state in the real relational tables defined in
// ../schema.sql (one row per member/transaction/etc.), not as one blob
// row — so the data stays queryable in the Neon SQL editor. Every save
// replaces the full contents of every table inside one transaction; this
// is the simplest approach that guarantees the relational tables always
// match the blob the frontend just sent. Keep the DDL below in sync with
// schema.sql if either changes.

import { Pool } from '@neondatabase/serverless';

// Extra headroom for larger saves/loads (real data now runs to thousands of
// transaction rows) — actual cap depends on the Vercel plan.
export const config = { maxDuration: 60 };

let pool;
function getPool() {
  if (!pool) pool = new Pool({ connectionString: process.env.DATABASE_URL });
  return pool;
}

async function ensureSchema(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    monthly_due NUMERIC DEFAULT 0,
    opening_balance NUMERIC DEFAULT 0,
    status TEXT DEFAULT 'active',
    accrued_months JSONB DEFAULT '[]'
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    member_id TEXT REFERENCES members(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    amount NUMERIC NOT NULL,
    date TEXT NOT NULL,
    note TEXT,
    account TEXT
  )`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_transactions_member ON transactions(member_id)`);
  await client.query(`CREATE TABLE IF NOT EXISTS disbursements (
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
  )`);
  // ADD COLUMN IF NOT EXISTS too — the disbursements table already exists
  // in production without these columns, so CREATE TABLE IF NOT EXISTS above
  // is a no-op against it (same reasoning as payables.member_id). refunds
  // holds money returned after the expense was paid out ([{id, date,
  // amount, account, note}, ...]) — the expense keeps its original amount,
  // refunds are tracked separately rather than editing it down.
  await client.query(`ALTER TABLE disbursements ADD COLUMN IF NOT EXISTS payable_id TEXT`);
  await client.query(`ALTER TABLE disbursements ADD COLUMN IF NOT EXISTS refunds JSONB DEFAULT '[]'`);
  await client.query(`CREATE TABLE IF NOT EXISTS users (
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
  )`);
  // ADD COLUMN IF NOT EXISTS too — this table already exists in production
  // without these columns (same reasoning as disbursements.payable_id
  // above). failed_attempts/locked_at were previously tracked only on the
  // in-memory db object and never actually saved here, so an account
  // lockout silently reset itself on the next page load; phone/email are
  // new, used to automatically WhatsApp/email a person their new password
  // when an admin resets it, instead of only telling the admin to relay
  // it manually. session_version is bumped every time a password is
  // reset, so a browser already signed in as that user (session restore
  // only ever checked the username still existed, never the password)
  // gets forced back to the login screen instead of staying signed in on
  // the old password forever — this MUST persist across saves/loads, or
  // the very next admin reload would silently undo the invalidation.
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_attempts INT DEFAULT 0`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_at TEXT`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INT DEFAULT 0`);
  await client.query(`CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    opening_balance NUMERIC DEFAULT 0
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS payables (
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
  )`);
  // ADD COLUMN IF NOT EXISTS, not just declared in the CREATE TABLE above,
  // because CREATE TABLE IF NOT EXISTS is a no-op against a payables table
  // that already exists in production (it predates member_id). payments
  // holds the partial-payment history ([{id, date, amount, type:"bank"|
  // "thirdparty", account, payerName, expectsReimbursement}, ...]) — a
  // "thirdparty" entry means someone paid the vendor directly, outside the
  // organization's own account, so it reduces what's owed without any
  // disbursement/account impact. received_account is the mirror image of
  // receivables.given_account: set only when the bill represents a loan
  // the organization actually took in cash right away (deposited into
  // this account at creation), as opposed to an ordinary bill owed for
  // something already consumed with no immediate cash movement.
  await client.query(`ALTER TABLE payables ADD COLUMN IF NOT EXISTS member_id TEXT REFERENCES members(id) ON DELETE SET NULL`);
  await client.query(`ALTER TABLE payables ADD COLUMN IF NOT EXISTS payments JSONB DEFAULT '[]'`);
  await client.query(`ALTER TABLE payables ADD COLUMN IF NOT EXISTS received_account TEXT`);
  // reimbursement_for: set only on a payable auto-created because someone
  // paid another bill directly and expects to be paid back — points at
  // that original payable's id, so the general ledger doesn't post it as
  // a second/duplicate new expense (see buildJournalEntries() in
  // index.html).
  await client.query(`ALTER TABLE payables ADD COLUMN IF NOT EXISTS reimbursement_for TEXT`);
  await client.query(`CREATE TABLE IF NOT EXISTS receivables (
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
  )`);
  // ADD COLUMN IF NOT EXISTS too, in case this table was already created by
  // an earlier deploy before given_account/payments existed (same reasoning
  // as payables.member_id above). payments holds the partial-payment
  // history ([{id, date, amount, account}, ...]) that lets a loan/charge be
  // paid back in installments instead of only all-at-once.
  await client.query(`ALTER TABLE receivables ADD COLUMN IF NOT EXISTS given_account TEXT`);
  await client.query(`ALTER TABLE receivables ADD COLUMN IF NOT EXISTS payments JSONB DEFAULT '[]'`);
  await client.query(`CREATE TABLE IF NOT EXISTS groups (
    group_name TEXT PRIMARY KEY,
    wakiil TEXT,
    member_names JSONB DEFAULT '[]'
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS password_reset_requests (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    requested_at TEXT,
    status TEXT DEFAULT 'pending'
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS activity_log (
    id TEXT PRIMARY KEY,
    ts TEXT NOT NULL,
    actor TEXT,
    action TEXT,
    details TEXT,
    status TEXT
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS pending_actions (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    payload JSONB NOT NULL,
    label TEXT,
    requested_by TEXT,
    requested_at TEXT,
    status TEXT DEFAULT 'pending'
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )`);
  // Single-row version counter for optimistic concurrency — see the save()
  // conflict check below and schema.sql for why this exists.
  await client.query(`CREATE TABLE IF NOT EXISTS app_version (
    id INT PRIMARY KEY DEFAULT 1,
    version INT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await client.query(`INSERT INTO app_version (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING`);
}

async function loadState(client) {
  // ORDER BY everywhere: without it, Postgres doesn't guarantee row order,
  // and since saveState() fully deletes and reinserts every table on every
  // save, row order can drift between saves. Application code (e.g. which
  // account is treated as the default "first" one) must never assume a
  // SELECT with no ORDER BY comes back in insertion order.
  const [members, transactions, disbursements, users, accounts, payables, receivables, groups, passwordResetRequests, activityLog, pendingActions, settingsRows] =
    await Promise.all([
      client.query('SELECT * FROM members ORDER BY id'),
      client.query('SELECT * FROM transactions ORDER BY id'),
      client.query('SELECT * FROM disbursements ORDER BY id'),
      client.query('SELECT * FROM users ORDER BY id'),
      client.query('SELECT * FROM accounts ORDER BY id'),
      client.query('SELECT * FROM payables ORDER BY id'),
      client.query('SELECT * FROM receivables ORDER BY id'),
      client.query('SELECT * FROM groups ORDER BY group_name'),
      client.query('SELECT * FROM password_reset_requests ORDER BY id'),
      client.query('SELECT * FROM activity_log ORDER BY id'),
      client.query('SELECT * FROM pending_actions ORDER BY id'),
      client.query('SELECT * FROM app_settings'),
    ]);

  const txByMember = {};
  for (const t of transactions.rows) {
    (txByMember[t.member_id] ||= []).push({
      id: t.id, type: t.type, amount: Number(t.amount), date: t.date, note: t.note, account: t.account,
    });
  }

  const settings = {};
  for (const row of settingsRows.rows) settings[row.key] = row.value;

  return {
    members: members.rows.map(m => ({
      id: m.id,
      name: m.name,
      phone: m.phone,
      monthlyDue: Number(m.monthly_due),
      openingBalance: Number(m.opening_balance),
      status: m.status,
      accruedMonths: m.accrued_months || [],
      transactions: txByMember[m.id] || [],
    })),
    disbursements: disbursements.rows.map(d => ({
      id: d.id, category: d.category, amount: Number(d.amount), date: d.date,
      recipient: d.recipient, sharedWith: d.shared_with, memo: d.memo, account: d.account,
      payableId: d.payable_id, refunds: d.refunds || [],
    })),
    users: users.rows.map(u => ({
      id: u.id, username: u.username, password: u.password, role: u.role, permissions: u.permissions || {},
      phone: u.phone, email: u.email, failedAttempts: Number(u.failed_attempts) || 0, lockedAt: u.locked_at,
      sessionVersion: Number(u.session_version) || 0,
    })),
    accounts: accounts.rows.map(a => ({ id: a.id, name: a.name, openingBalance: Number(a.opening_balance) })),
    payables: payables.rows.map(p => ({
      id: p.id, vendor: p.vendor, amount: Number(p.amount), dueDate: p.due_date,
      description: p.description, status: p.status, createdDate: p.created_date, paidDate: p.paid_date,
      memberId: p.member_id, payments: p.payments || [], receivedAccount: p.received_account,
      reimbursementFor: p.reimbursement_for,
    })),
    receivables: receivables.rows.map(r => ({
      id: r.id, memberId: r.member_id, memberName: r.member_name, amount: Number(r.amount), dueDate: r.due_date,
      description: r.description, status: r.status, createdDate: r.created_date, paidDate: r.paid_date, account: r.account,
      givenAccount: r.given_account,
      payments: r.payments || [],
    })),
    groups: groups.rows.map(g => ({
      group: g.group_name, wakiil: g.wakiil, memberNames: g.member_names || [],
    })),
    passwordResetRequests: passwordResetRequests.rows.map(r => ({
      id: r.id, username: r.username, requestedAt: r.requested_at, status: r.status,
    })),
    activityLog: activityLog.rows.map(a => ({
      id: a.id, ts: a.ts, actor: a.actor, action: a.action, details: a.details, status: a.status,
    })),
    pendingActions: pendingActions.rows.map(p => ({
      id: p.id, type: p.type, payload: p.payload, label: p.label,
      requestedBy: p.requested_by, requestedAt: p.requested_at, status: p.status,
    })),
    settings,
  };
}

// Inserts many rows in chunked multi-row statements instead of one
// round-trip per row. At real data volumes (hundreds of members, thousands
// of transactions), one-row-at-a-time awaited inserts add up to thousands
// of sequential network round-trips per save — easily enough to exceed a
// serverless function's execution time limit. A single multi-row INSERT
// per chunk does the same work in a handful of round-trips.
//
// ON CONFLICT DO NOTHING on conflictKey is critical, not cosmetic: this
// runs right after DELETE FROM <table> in the same transaction, so the
// only way a unique-constraint violation happens is a duplicate id/key
// *within the incoming data itself* (e.g. two accounts that both ended up
// with id "acc_external_cases" from an earlier bug). Without this, that
// single duplicate throws, the whole transaction rolls back, and NOTHING
// saves — every save fails forever afterward, always reverting to
// whatever was last actually persisted. Silently dropping the duplicate
// is far safer than that.
async function batchInsert(client, table, columns, rows, conflictKey = 'id', chunkSize = 500) {
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const params = [];
    const tuples = chunk.map((row) => {
      const placeholders = row.map((_, j) => `$${params.length + j + 1}`);
      params.push(...row);
      return `(${placeholders.join(',')})`;
    });
    await client.query(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES ${tuples.join(',')} ON CONFLICT (${conflictKey}) DO NOTHING`,
      params
    );
  }
}

// expectedVersion is the version this client last saw. Returns
// {conflict: true, version} without writing anything if another save won
// the race in between — SELECT ... FOR UPDATE locks the version row for
// the whole transaction, so a second, concurrent call to this same
// function blocks until the first one commits (or rolls back) and then
// sees its bumped version, instead of a plain "check, then write" that two
// simultaneous requests could both pass. expectedVersion === null skips
// the check entirely (used only as a fallback for an old cached frontend
// that predates this check and never sends one).
async function saveState(client, state, expectedVersion) {
  await client.query('BEGIN');
  try {
    const versionRow = await client.query('SELECT version FROM app_version WHERE id = 1 FOR UPDATE');
    const currentVersion = versionRow.rows[0] ? versionRow.rows[0].version : 1;
    if (expectedVersion !== null && expectedVersion !== currentVersion) {
      await client.query('ROLLBACK');
      return { conflict: true, version: currentVersion };
    }

    await client.query('DELETE FROM transactions');
    await client.query('DELETE FROM members');
    await client.query('DELETE FROM disbursements');
    await client.query('DELETE FROM users');
    await client.query('DELETE FROM accounts');
    await client.query('DELETE FROM payables');
    await client.query('DELETE FROM receivables');
    await client.query('DELETE FROM groups');
    await client.query('DELETE FROM password_reset_requests');
    await client.query('DELETE FROM activity_log');
    await client.query('DELETE FROM pending_actions');
    await client.query('DELETE FROM app_settings');

    await batchInsert(
      client, 'members',
      ['id', 'name', 'phone', 'monthly_due', 'opening_balance', 'status', 'accrued_months'],
      (state.members || []).map(m => [m.id, m.name, m.phone || null, m.monthlyDue || 0, m.openingBalance || 0, m.status || 'active', JSON.stringify(m.accruedMonths || [])])
    );
    const allTx = [];
    for (const m of state.members || []) {
      for (const t of m.transactions || []) {
        allTx.push([t.id, m.id, t.type, t.amount, t.date, t.note || null, t.account || null]);
      }
    }
    await batchInsert(client, 'transactions', ['id', 'member_id', 'type', 'amount', 'date', 'note', 'account'], allTx);

    await batchInsert(
      client, 'disbursements',
      ['id', 'category', 'amount', 'date', 'recipient', 'shared_with', 'memo', 'account', 'payable_id', 'refunds'],
      (state.disbursements || []).map(d => [d.id, d.category, d.amount, d.date, d.recipient || null, d.sharedWith || null, d.memo || null, d.account || null, d.payableId || null, JSON.stringify(d.refunds || [])])
    );
    await batchInsert(
      client, 'users',
      ['id', 'username', 'password', 'role', 'permissions', 'phone', 'email', 'failed_attempts', 'locked_at', 'session_version'],
      (state.users || []).map(u => [u.id, u.username, u.password, u.role || 'staff', JSON.stringify(u.permissions || {}), u.phone || null, u.email || null, u.failedAttempts || 0, u.lockedAt || null, u.sessionVersion || 0])
    );
    await batchInsert(
      client, 'accounts',
      ['id', 'name', 'opening_balance'],
      (state.accounts || []).map(a => [a.id, a.name, a.openingBalance || 0])
    );
    await batchInsert(
      client, 'payables',
      ['id', 'vendor', 'amount', 'due_date', 'description', 'status', 'created_date', 'paid_date', 'member_id', 'payments', 'received_account', 'reimbursement_for'],
      (state.payables || []).map(p => [p.id, p.vendor, p.amount, p.dueDate || null, p.description || null, p.status || 'unpaid', p.createdDate || null, p.paidDate || null, p.memberId || null, JSON.stringify(p.payments || []), p.receivedAccount || null, p.reimbursementFor || null])
    );
    await batchInsert(
      client, 'receivables',
      ['id', 'member_id', 'member_name', 'amount', 'due_date', 'description', 'status', 'created_date', 'paid_date', 'account', 'given_account', 'payments'],
      (state.receivables || []).map(r => [r.id, r.memberId || null, r.memberName || null, r.amount, r.dueDate || null, r.description || null, r.status || 'unpaid', r.createdDate || null, r.paidDate || null, r.account || null, r.givenAccount || null, JSON.stringify(r.payments || [])])
    );
    await batchInsert(
      client, 'groups',
      ['group_name', 'wakiil', 'member_names'],
      (state.groups || []).map(g => [g.group, g.wakiil || null, JSON.stringify(g.memberNames || [])]),
      'group_name'
    );
    await batchInsert(
      client, 'password_reset_requests',
      ['id', 'username', 'requested_at', 'status'],
      (state.passwordResetRequests || []).map(r => [r.id, r.username, r.requestedAt || null, r.status || 'pending'])
    );
    await batchInsert(
      client, 'activity_log',
      ['id', 'ts', 'actor', 'action', 'details', 'status'],
      (state.activityLog || []).map(a => [a.id, a.ts, a.actor || null, a.action || null, a.details || null, a.status || null])
    );
    await batchInsert(
      client, 'pending_actions',
      ['id', 'type', 'payload', 'label', 'requested_by', 'requested_at', 'status'],
      (state.pendingActions || []).map(p => [p.id, p.type, JSON.stringify(p.payload || {}), p.label || null, p.requestedBy || null, p.requestedAt || null, p.status || 'pending'])
    );
    await batchInsert(
      client, 'app_settings',
      ['key', 'value'],
      Object.entries(state.settings || {}).map(([key, value]) => [key, String(value)]),
      'key'
    );
    const newVersion = currentVersion + 1;
    await client.query('UPDATE app_version SET version = $1, updated_at = now() WHERE id = 1', [newVersion]);
    await client.query('COMMIT');
    return { conflict: false, version: newVersion };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

// Gates every request behind a shared secret (X-Api-Secret header) that must
// match the API_SECRET env var. Without this, the endpoint returns the full
// database — including every user's password — to anyone who requests it, no
// login required, since the frontend's login screen is a client-side-only
// gate that never talks to the server. Fails closed (500) if API_SECRET
// isn't configured, rather than silently running unauthenticated.
function checkAuth(req, res) {
  const apiSecret = process.env.API_SECRET;
  if (!apiSecret) {
    res.status(500).json({ error: 'Server not configured: API_SECRET is missing' });
    return false;
  }
  if (req.headers['x-api-secret'] !== apiSecret) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

export default async function handler(req, res) {
  if (!checkAuth(req, res)) return;
  const client = await getPool().connect();
  try {
    await ensureSchema(client);

    if (req.method === 'GET') {
      const state = await loadState(client);
      const versionRes = await client.query('SELECT version FROM app_version WHERE id = 1');
      const version = versionRes.rows[0] ? versionRes.rows[0].version : 1;
      res.status(200).json({ value: JSON.stringify(state), version });
      return;
    }

    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') body = JSON.parse(body);
      if (!body || typeof body.value !== 'string') {
        res.status(400).json({ error: 'Expected { value: <json string> }' });
        return;
      }
      const state = JSON.parse(body.value);
      const expectedVersion = typeof body.expectedVersion === 'number' ? body.expectedVersion : null;
      const result = await saveState(client, state, expectedVersion);
      if (result.conflict) {
        res.status(409).json({ error: 'conflict', version: result.version });
        return;
      }
      res.status(200).json({ ok: true, version: result.version });
      return;
    }

    res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
}
