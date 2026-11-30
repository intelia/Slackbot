'use strict';

const Database = require('better-sqlite3');
const crypto   = require('crypto');
const path     = require('path');

const db = new Database(path.join(__dirname, '../../zupa-orders.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS confirmed_orders (
    hash         TEXT PRIMARY KEY,
    order_number TEXT,
    customer_name TEXT,
    confirmed_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS live_orders (
    channel_ts   TEXT PRIMARY KEY,
    order_number TEXT NOT NULL,
    order_json   TEXT NOT NULL,
    confirmed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pending_orders (
    channel_ts TEXT PRIMARY KEY,
    order_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS csr_initials (
    initial      TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    slack_user_id TEXT,
    updated_at   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_branches (
    slack_user_id TEXT NOT NULL,
    branch        TEXT NOT NULL,
    set_by        TEXT,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (slack_user_id, branch)
  );
  CREATE TABLE IF NOT EXISTS no_payment_channels (
    channel_id   TEXT PRIMARY KEY,
    channel_name TEXT,
    set_by       TEXT,
    updated_at   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notified_external_orders (
    order_id     TEXT PRIMARY KEY,
    order_number TEXT,
    platform     TEXT,
    posted_at    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS iou_channels (
    channel_id   TEXT PRIMARY KEY,
    channel_name TEXT,
    set_by       TEXT,
    updated_at   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS iou_users (
    phone      TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ious (
    id               TEXT PRIMARY KEY,
    phone            TEXT NOT NULL,
    employee_name    TEXT NOT NULL,
    channel_id       TEXT NOT NULL,
    ts               TEXT NOT NULL,
    order_number     TEXT,
    client_reference TEXT,
    amount           REAL NOT NULL,
    created_at       INTEGER NOT NULL,
    settled          INTEGER NOT NULL DEFAULT 0,
    settled_at       INTEGER,
    settled_by       TEXT
  );
  CREATE TABLE IF NOT EXISTS shared_payment_candidates (
    channel_ts      TEXT PRIMARY KEY,
    channel_id      TEXT NOT NULL,
    ts              TEXT NOT NULL,
    thread_ts       TEXT,
    customer_name   TEXT,
    recipient_name  TEXT,
    order_total     REAL NOT NULL,
    client_reference TEXT,
    marked_by       TEXT,
    marked_at       INTEGER NOT NULL
  );
`);

// user_branches briefly shipped as single-branch-per-user (PK on slack_user_id
// alone) before multi-branch support was added — migrate any such table to the
// composite-key schema, preserving existing rows.
try {
  const cols = db.prepare("PRAGMA table_info(user_branches)").all();
  const isOldSchema = cols.length > 0 && !cols.some((c) => c.name === 'branch' && c.pk > 0);
  if (isOldSchema) {
    const oldRows = db.prepare('SELECT slack_user_id, branch, set_by, updated_at FROM user_branches').all();
    db.exec('DROP TABLE user_branches');
    db.exec(`
      CREATE TABLE user_branches (
        slack_user_id TEXT NOT NULL,
        branch        TEXT NOT NULL,
        set_by        TEXT,
        updated_at    INTEGER NOT NULL,
        PRIMARY KEY (slack_user_id, branch)
      )
    `);
    const insert = db.prepare(
      'INSERT OR REPLACE INTO user_branches (slack_user_id, branch, set_by, updated_at) VALUES (?, ?, ?, ?)'
    );
    for (const r of oldRows) insert.run(r.slack_user_id, r.branch, r.set_by, r.updated_at);
  }
} catch (_) {}

// Migrations
try { db.exec('ALTER TABLE live_orders ADD COLUMN confirmed_by TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE live_orders ADD COLUMN otp_override INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE live_orders ADD COLUMN otp_authorized_by TEXT'); } catch (_) {}

const LAGOS_OFFSET_MS = 60 * 60 * 1000; // Africa/Lagos = UTC+1

function lagosDateBounds(offsetDays = 0) {
  const localNow = Date.now() + LAGOS_OFFSET_MS + offsetDays * 86_400_000;
  const localMidnight = localNow - (localNow % 86_400_000);
  const startMs = localMidnight - LAGOS_OFFSET_MS;
  return { startMs, endMs: startMs + 86_400_000 };
}

// Same as lagosDateBounds, but for an absolute Lagos-local calendar date ("YYYY-MM-DD")
// instead of an offset from now. Lets callers recompute a specific day's bounds later
// (e.g. from a button click) without depending on "now" at click time.
function lagosDateBoundsForDate(dateStr) {
  const startMs = Date.parse(`${dateStr}T00:00:00+01:00`);
  return { startMs, endMs: startMs + 86_400_000 };
}

function lagosWeekBounds() {
  const { startMs: todayStart } = lagosDateBounds(0);
  const lagosDate = new Date(todayStart + LAGOS_OFFSET_MS);
  const dow = lagosDate.getUTCDay(); // 0=Sun, 1=Mon, ...
  const daysFromMonday = dow === 0 ? 6 : dow - 1;
  const weekStart = todayStart - daysFromMonday * 86_400_000;
  return { startMs: weekStart, endMs: weekStart + 7 * 86_400_000 };
}

function lagosMonthBounds() {
  const { startMs: todayStart } = lagosDateBounds(0);
  const lagosDate = new Date(todayStart + LAGOS_OFFSET_MS);
  const year  = lagosDate.getUTCFullYear();
  const month = lagosDate.getUTCMonth();
  return {
    startMs: Date.UTC(year, month, 1)     - LAGOS_OFFSET_MS,
    endMs:   Date.UTC(year, month + 1, 1) - LAGOS_OFFSET_MS,
  };
}

// Month bounds for the Lagos-local month `monthsOffset` away from the
// current one (0 = this month, -1 = last month, 1 = next month, ...) — lets
// a modal page back/forward through months independent of "now" at click time.
function lagosMonthBoundsForOffset(monthsOffset = 0) {
  const { startMs: todayStart } = lagosDateBounds(0);
  const lagosDate = new Date(todayStart + LAGOS_OFFSET_MS);
  const year = lagosDate.getUTCFullYear();
  const month = lagosDate.getUTCMonth() + monthsOffset;
  return {
    startMs: Date.UTC(year, month, 1) - LAGOS_OFFSET_MS,
    endMs: Date.UTC(year, month + 1, 1) - LAGOS_OFFSET_MS,
  };
}

function isLastDayOfLagosMonth() {
  const { startMs: todayStart }    = lagosDateBounds(0);
  const { startMs: tomorrowStart } = lagosDateBounds(1);
  return new Date(todayStart    + LAGOS_OFFSET_MS).getUTCMonth() !==
         new Date(tomorrowStart + LAGOS_OFFSET_MS).getUTCMonth();
}

function hashRaw(rawMessage) {
  const normalized = (rawMessage || '').trim().replace(/\s+/g, ' ').toLowerCase();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function findDuplicate(rawMessage) {
  return db.prepare('SELECT * FROM confirmed_orders WHERE hash = ?').get(hashRaw(rawMessage)) || null;
}

function recordOrder(rawMessage, orderNumber, customerName) {
  db.prepare(
    'INSERT OR REPLACE INTO confirmed_orders (hash, order_number, customer_name, confirmed_at) VALUES (?, ?, ?, ?)'
  ).run(hashRaw(rawMessage), orderNumber || null, customerName || null, Date.now());
}

function saveConfirmedOrder(channelId, ts, order, confirmedBy, opts = {}) {
  db.prepare(
    'INSERT OR REPLACE INTO live_orders (channel_ts, order_number, order_json, confirmed_at, confirmed_by, otp_override, otp_authorized_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    `${channelId}:${ts}`, order.orderNumber || '', JSON.stringify(order), Date.now(),
    confirmedBy || null, opts.otpOverride ? 1 : 0, opts.otpAuthorizedBy || null
  );
}

function getDailySummary(userId, offsetDays = 0) {
  const { startMs, endMs } = lagosDateBounds(offsetDays);
  return db.prepare(
    'SELECT order_json, confirmed_at FROM live_orders WHERE confirmed_by = ? AND confirmed_at >= ? AND confirmed_at < ? ORDER BY confirmed_at ASC'
  ).all(userId, startMs, endMs).map(r => ({ ...JSON.parse(r.order_json), _confirmedAt: r.confirmed_at }));
}

// Returns every order confirmed today across ALL channels,
// with _channelId / _ts / _confirmedBy / _confirmedAt injected.
// _channelId + _ts identify the order's main Slack thread (root message).
function getAllOrdersToday(offsetDays = 0) {
  const { startMs, endMs } = lagosDateBounds(offsetDays);
  return db.prepare(
    'SELECT channel_ts, order_json, confirmed_at, confirmed_by FROM live_orders WHERE confirmed_at >= ? AND confirmed_at < ? ORDER BY confirmed_at ASC'
  ).all(startMs, endMs).map(r => ({
    ...JSON.parse(r.order_json),
    _channelId:   r.channel_ts.split(':')[0],
    _ts:          r.channel_ts.split(':')[1],
    _confirmedAt: r.confirmed_at,
    _confirmedBy: r.confirmed_by,
  }));
}

function getOrdersForPeriod(startMs, endMs) {
  return db.prepare(
    'SELECT channel_ts, order_json, confirmed_at, confirmed_by FROM live_orders WHERE confirmed_at >= ? AND confirmed_at < ? ORDER BY confirmed_at ASC'
  ).all(startMs, endMs).map(r => ({
    ...JSON.parse(r.order_json),
    _channelId:   r.channel_ts.split(':')[0],
    _ts:          r.channel_ts.split(':')[1],
    _confirmedAt: r.confirmed_at,
    _confirmedBy: r.confirmed_by,
  }));
}

function getOtpOverridesForPeriod(startMs, endMs) {
  return db.prepare(
    'SELECT order_json, confirmed_at, confirmed_by, otp_authorized_by FROM live_orders WHERE otp_override = 1 AND confirmed_at >= ? AND confirmed_at < ? ORDER BY confirmed_at ASC'
  ).all(startMs, endMs).map(r => ({
    ...JSON.parse(r.order_json),
    _confirmedAt:     r.confirmed_at,
    _confirmedBy:     r.confirmed_by,
    _otpAuthorizedBy: r.otp_authorized_by,
  }));
}

function getConfirmedOrder(channelId, ts) {
  const row = db.prepare('SELECT order_json FROM live_orders WHERE channel_ts = ?').get(`${channelId}:${ts}`);
  return row ? JSON.parse(row.order_json) : null;
}

function getConfirmedOrderRow(channelId, ts) {
  const row = db.prepare('SELECT order_json, confirmed_by FROM live_orders WHERE channel_ts = ?').get(`${channelId}:${ts}`);
  if (!row) return null;
  return { order: JSON.parse(row.order_json), confirmedBy: row.confirmed_by };
}

// Fallback for when the channel_ts key a button click re-derives doesn't
// match what was actually stored (e.g. an order confirmed from an @mention
// that was itself a reply inside an existing thread — Slack silently
// re-roots such replies to that thread's true root, which can differ from
// the mention's own ts recorded as slackRootTs at confirm time). Returns the
// row's real channelId/ts too, so callers use the correct key from then on.
function getConfirmedOrderRowByOrderNumber(orderNumber) {
  if (!orderNumber) return null;
  const row = db.prepare('SELECT channel_ts, order_json, confirmed_by FROM live_orders WHERE order_number = ?').get(orderNumber);
  if (!row) return null;
  const colonIdx = row.channel_ts.indexOf(':');
  return {
    channelId: row.channel_ts.slice(0, colonIdx),
    ts: row.channel_ts.slice(colonIdx + 1),
    order: JSON.parse(row.order_json),
    confirmedBy: row.confirmed_by,
  };
}

function updateConfirmedOrder(channelId, ts, order) {
  db.prepare(
    'UPDATE live_orders SET order_json = ? WHERE channel_ts = ?'
  ).run(JSON.stringify(order), `${channelId}:${ts}`);
}

// ── Pending orders (survives bot restarts) ────────────────────────────────────

function savePendingOrder(channelId, ts, order) {
  db.prepare('INSERT OR REPLACE INTO pending_orders (channel_ts, order_json, updated_at) VALUES (?, ?, ?)')
    .run(`${channelId}:${ts}`, JSON.stringify(order), Date.now());
}

function deletePendingOrder(channelId, ts) {
  db.prepare('DELETE FROM pending_orders WHERE channel_ts = ?').run(`${channelId}:${ts}`);
}

function clearAllPendingOrders() {
  db.prepare('DELETE FROM pending_orders').run();
}

function getAllPendingOrders() {
  return db.prepare('SELECT channel_ts, order_json FROM pending_orders ORDER BY updated_at ASC').all()
    .map(r => {
      const colonIdx = r.channel_ts.indexOf(':');
      return {
        channelId: r.channel_ts.slice(0, colonIdx),
        ts:        r.channel_ts.slice(colonIdx + 1),
        order:     JSON.parse(r.order_json),
      };
    });
}

// ── CSR initials ─────────────────────────────────────────────────────────────

function setCsrInitial(initial, name, slackUserId) {
  db.prepare(
    'INSERT OR REPLACE INTO csr_initials (initial, name, slack_user_id, updated_at) VALUES (?, ?, ?, ?)'
  ).run(initial.toUpperCase(), name, slackUserId || null, Date.now());
}

function getCsrByInitial(initial) {
  return db.prepare('SELECT initial, name FROM csr_initials WHERE initial = ?').get(initial.toUpperCase());
}

function getAllCsrInitials() {
  return db.prepare('SELECT initial, name FROM csr_initials ORDER BY initial ASC').all();
}

// ── User → branch assignments (a user can be assigned more than one) ────────

function addUserBranch(slackUserId, branch, setBy) {
  db.prepare(
    'INSERT OR REPLACE INTO user_branches (slack_user_id, branch, set_by, updated_at) VALUES (?, ?, ?, ?)'
  ).run(slackUserId, branch, setBy || null, Date.now());
}

// Omit `branch` to remove every branch assigned to this user (full unassign).
// Returns the number of rows removed.
function removeUserBranch(slackUserId, branch) {
  if (branch) {
    return db.prepare('DELETE FROM user_branches WHERE slack_user_id = ? AND branch = ?')
      .run(slackUserId, branch).changes;
  }
  return db.prepare('DELETE FROM user_branches WHERE slack_user_id = ?')
    .run(slackUserId).changes;
}

function getUserBranches(slackUserId) {
  if (!slackUserId) return [];
  return db.prepare('SELECT branch FROM user_branches WHERE slack_user_id = ? ORDER BY branch ASC')
    .all(slackUserId).map((r) => r.branch);
}

function getAllUserBranches() {
  return db.prepare('SELECT slack_user_id, branch FROM user_branches ORDER BY slack_user_id ASC, branch ASC').all();
}

// ── No-payment channels (orders here skip payment verification + OTP) ──────
// A dedicated channel (e.g. for orders known not to need online payment
// matching) can be marked exempt — every order parsed there is tagged
// order.paymentExempt and can always be confirmed, same as an OTP override
// but without ever involving OTP or a payment search at all.

function setNoPaymentChannel(channelId, channelName, setBy) {
  db.prepare(
    'INSERT OR REPLACE INTO no_payment_channels (channel_id, channel_name, set_by, updated_at) VALUES (?, ?, ?, ?)'
  ).run(channelId, channelName || null, setBy || null, Date.now());
}

function removeNoPaymentChannel(channelId) {
  return db.prepare('DELETE FROM no_payment_channels WHERE channel_id = ?').run(channelId).changes;
}

function isNoPaymentChannel(channelId) {
  if (!channelId) return false;
  return !!db.prepare('SELECT 1 FROM no_payment_channels WHERE channel_id = ?').get(channelId);
}

function getAllNoPaymentChannels() {
  return db.prepare('SELECT * FROM no_payment_channels ORDER BY updated_at DESC').all();
}

// ── IOU channels (staff buy on credit, repaid from payroll) ─────────────────
// A dedicated channel where every confirmed order is tagged order.isIou —
// same payment-exemption as a no-payment channel, plus debt tracking (see
// the `ious`/`iou_users` tables below). Seeded via scripts/seed-iou-channel.js,
// same deliberately-not-a-slash-command pattern as no_payment_channels.

function setIouChannel(channelId, channelName, setBy) {
  db.prepare(
    'INSERT OR REPLACE INTO iou_channels (channel_id, channel_name, set_by, updated_at) VALUES (?, ?, ?, ?)'
  ).run(channelId, channelName || null, setBy || null, Date.now());
}

function removeIouChannel(channelId) {
  return db.prepare('DELETE FROM iou_channels WHERE channel_id = ?').run(channelId).changes;
}

function isIouChannel(channelId) {
  if (!channelId) return false;
  return !!db.prepare('SELECT 1 FROM iou_channels WHERE channel_id = ?').get(channelId);
}

function getAllIouChannels() {
  return db.prepare('SELECT * FROM iou_channels ORDER BY updated_at DESC').all();
}

// Phone → name registry, populated lazily. The name is set once, the first
// time a phone number is seen in an IOU channel, and never overwritten by a
// later order under the same phone (deliberate — a bad paste shouldn't be
// able to silently rename someone's payroll record).
function getOrCreateIouUser(phone, fallbackName) {
  const existing = db.prepare('SELECT * FROM iou_users WHERE phone = ?').get(phone);
  if (existing) return existing;
  const name = (fallbackName || '').trim() || phone;
  db.prepare('INSERT INTO iou_users (phone, name, created_at) VALUES (?, ?, ?)').run(phone, name, Date.now());
  return { phone, name, created_at: Date.now() };
}

// One row per IOU order — shaped like a payment receipt. `id` is also sent
// to Zupa as the order's own paymentReference (see src/zupa.js), so the
// order shows up as matched/paid in Zupa's own reporting — the debt itself
// (has it actually been repaid via payroll) is tracked here, not there.
function recordIou({ id, phone, employeeName, channelId, ts, orderNumber, clientReference, amount }) {
  db.prepare(`
    INSERT INTO ious (id, phone, employee_name, channel_id, ts, order_number, client_reference, amount, created_at, settled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(id, phone, employeeName, channelId, ts, orderNumber || null, clientReference || null, amount, Date.now());
}

function getIousForPeriod(startMs, endMs) {
  return db.prepare('SELECT * FROM ious WHERE created_at >= ? AND created_at < ? ORDER BY created_at ASC').all(startMs, endMs);
}

function markIouSettled(id, settledBy) {
  return db.prepare('UPDATE ious SET settled = 1, settled_at = ?, settled_by = ? WHERE id = ?').run(Date.now(), settledBy || null, id).changes;
}

function markIouUnsettled(id) {
  return db.prepare('UPDATE ious SET settled = 0, settled_at = NULL, settled_by = NULL WHERE id = ?').run(id).changes;
}

// Bulk-settles every still-outstanding IOU for one phone number within a
// period (used by "Mark Employee Paid"). Returns the number of rows changed.
function markIouSettledForPhoneInPeriod(phone, startMs, endMs, settledBy) {
  return db.prepare(`
    UPDATE ious SET settled = 1, settled_at = ?, settled_by = ?
    WHERE phone = ? AND created_at >= ? AND created_at < ? AND settled = 0
  `).run(Date.now(), settledBy || null, phone, startMs, endMs).changes;
}

// Bulk-settles every still-outstanding IOU within a period (used by "Mark
// Entire Month Paid"). Returns the number of rows changed.
function markIouSettledForPeriod(startMs, endMs, settledBy) {
  return db.prepare(`
    UPDATE ious SET settled = 1, settled_at = ?, settled_by = ?
    WHERE created_at >= ? AND created_at < ? AND settled = 0
  `).run(Date.now(), settledBy || null, startMs, endMs).changes;
}

// ── External order notifications (storefront / WhatsApp, dedup cache) ───────
// Prevents re-posting the same zupa-api order when a poll's lookback window
// overlaps the previous one (see src/slack/external-orders.js).

function wasExternalOrderNotified(orderId) {
  return !!db.prepare('SELECT 1 FROM notified_external_orders WHERE order_id = ?').get(orderId);
}

function markExternalOrderNotified(orderId, orderNumber, platform) {
  db.prepare(
    'INSERT OR IGNORE INTO notified_external_orders (order_id, order_number, platform, posted_at) VALUES (?, ?, ?, ?)'
  ).run(orderId, orderNumber || null, platform || null, Date.now());
}

// Keeps the dedup cache from growing forever — only the last few days of
// overlap window matter, so anything older is safe to drop.
function pruneOldNotifiedExternalOrders(olderThanMs = 7 * 86_400_000) {
  db.prepare('DELETE FROM notified_external_orders WHERE posted_at < ?').run(Date.now() - olderThanMs);
}

// ── Shared-payment candidates (CSR-flagged "may cover another order") ───────
// Orders a CSR has explicitly marked as unresolved (paymentStatus "not_found")
// and possibly part of a bigger transfer that also covers a sibling order not
// yet placed. Purely a discovery list for the "Link Payment From Another
// Order" picker — the actual payment search/allocation lives entirely in
// zupa-api (verify-sibling-payment + allocateReceiptToOrder); this table just
// remembers which orders are still waiting to be matched up.

function addSharedPaymentCandidate({ channelId, ts, threadTs, customerName, recipientName, orderTotal, clientReference, markedBy }) {
  db.prepare(`
    INSERT OR REPLACE INTO shared_payment_candidates
      (channel_ts, channel_id, ts, thread_ts, customer_name, recipient_name, order_total, client_reference, marked_by, marked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(`${channelId}:${ts}`, channelId, ts, threadTs || null, customerName || null, recipientName || null, orderTotal, clientReference || null, markedBy || null, Date.now());
}

function removeSharedPaymentCandidate(channelId, ts) {
  db.prepare('DELETE FROM shared_payment_candidates WHERE channel_ts = ?').run(`${channelId}:${ts}`);
}

function getSharedPaymentCandidate(channelId, ts) {
  return db.prepare('SELECT * FROM shared_payment_candidates WHERE channel_ts = ?').get(`${channelId}:${ts}`) || null;
}

function getAllSharedPaymentCandidates() {
  return db.prepare('SELECT * FROM shared_payment_candidates ORDER BY marked_at DESC').all();
}

// ── Bot metadata (version tracking, etc.) ────────────────────────────────────

function getMetaValue(key) {
  const row = db.prepare('SELECT value FROM bot_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMetaValue(key, value) {
  db.prepare('INSERT OR REPLACE INTO bot_meta (key, value) VALUES (?, ?)').run(key, String(value));
}

module.exports = {
  findDuplicate, recordOrder,
  saveConfirmedOrder, getConfirmedOrder, getConfirmedOrderRow, getConfirmedOrderRowByOrderNumber, updateConfirmedOrder,
  getDailySummary, getAllOrdersToday, getOrdersForPeriod, getOtpOverridesForPeriod,
  lagosDateBounds, lagosWeekBounds, lagosMonthBounds, lagosMonthBoundsForOffset, lagosDateBoundsForDate, isLastDayOfLagosMonth,
  savePendingOrder, deletePendingOrder, getAllPendingOrders, clearAllPendingOrders,
  getMetaValue, setMetaValue,
  setCsrInitial, getCsrByInitial, getAllCsrInitials,
  addUserBranch, removeUserBranch, getUserBranches, getAllUserBranches,
  addSharedPaymentCandidate, removeSharedPaymentCandidate,
  getSharedPaymentCandidate, getAllSharedPaymentCandidates,
  setNoPaymentChannel, removeNoPaymentChannel, isNoPaymentChannel, getAllNoPaymentChannels,
  wasExternalOrderNotified, markExternalOrderNotified, pruneOldNotifiedExternalOrders,
  setIouChannel, removeIouChannel, isIouChannel, getAllIouChannels,
  getOrCreateIouUser, recordIou, getIousForPeriod,
  markIouSettled, markIouUnsettled, markIouSettledForPhoneInPeriod, markIouSettledForPeriod,
};
