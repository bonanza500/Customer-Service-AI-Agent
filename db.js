// db.js — Otto's memory (SQLite version).
//
// Backed by a single otto.db file via better-sqlite3. All queries are
// synchronous (better-sqlite3 is sync by design — no callbacks, no promises,
// just fast C++ bindings to SQLite). Every exported function has the SAME
// name and signature as the old JSON version, so index.js and scheduler.js
// don't need changes.
//
// On first run, if an old otto-data.json exists, it's auto-migrated into
// the new database and renamed to otto-data.json.migrated.

import Database from "better-sqlite3";
import { readFileSync, renameSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_FILE = join(__dirname, "otto.db");
const OLD_JSON = join(__dirname, "otto-data.json");

const db = new Database(DB_FILE);

// Performance: WAL mode allows concurrent readers while writing.
db.pragma("journal_mode = WAL");

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    phone      TEXT PRIMARY KEY,
    name       TEXT,
    timezone   TEXT NOT NULL DEFAULT 'Asia/Jakarta',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id           TEXT PRIMARY KEY,
    phone        TEXT NOT NULL REFERENCES users(phone),
    task         TEXT NOT NULL,
    due          TEXT,
    status       TEXT NOT NULL DEFAULT 'open',
    reminded_at  TEXT,
    created_at   TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS meetings (
    id          TEXT PRIMARY KEY,
    phone       TEXT NOT NULL REFERENCES users(phone),
    title       TEXT NOT NULL,
    people      TEXT NOT NULL DEFAULT '[]',
    start       TEXT,
    status      TEXT NOT NULL DEFAULT 'scheduled',
    reminded_at TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS complaints (
    id          TEXT PRIMARY KEY,
    phone       TEXT NOT NULL REFERENCES users(phone),
    message     TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'keyword',
    status      TEXT NOT NULL DEFAULT 'open',
    created_at  TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    phone      TEXT NOT NULL,
    role       TEXT NOT NULL,          -- 'user' (customer) or 'model' (bot)
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_phone_status ON tasks(phone, status);
  CREATE INDEX IF NOT EXISTS idx_meetings_phone_status ON meetings(phone, status);
  CREATE INDEX IF NOT EXISTS idx_complaints_phone_status ON complaints(phone, status);
  CREATE INDEX IF NOT EXISTS idx_conversations_phone_id ON conversations(phone, id);
`);

// ---------------------------------------------------------------------------
// Prepared statements (compiled once, reused every call — fast).
// ---------------------------------------------------------------------------
const sql = {
  // users
  getUser:     db.prepare("SELECT * FROM users WHERE phone = ?"),
  insertUser:  db.prepare("INSERT INTO users (phone, name, timezone, created_at) VALUES (?, ?, ?, ?)"),
  updateName:  db.prepare("UPDATE users SET name = ? WHERE phone = ?"),

  // tasks
  insertTask:     db.prepare("INSERT INTO tasks (id, phone, task, due, status, reminded_at, created_at) VALUES (?, ?, ?, ?, 'open', NULL, ?)"),
  openTasks:      db.prepare("SELECT * FROM tasks WHERE phone = ? AND status = 'open' ORDER BY COALESCE(due, '9999')"),
  allTasks:       db.prepare("SELECT * FROM tasks WHERE phone = ? ORDER BY COALESCE(due, '9999')"),
  taskById:       db.prepare("SELECT * FROM tasks WHERE id = ? AND phone = ? AND status = 'open'"),
  taskByText:     db.prepare("SELECT * FROM tasks WHERE phone = ? AND status = 'open' AND LOWER(task) LIKE ? ORDER BY created_at DESC LIMIT 1"),
  completeTask:   db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?"),

  // meetings
  insertMeeting:  db.prepare("INSERT INTO meetings (id, phone, title, people, start, status, reminded_at, created_at) VALUES (?, ?, ?, ?, ?, 'scheduled', NULL, ?)"),
  openMeetings:   db.prepare("SELECT * FROM meetings WHERE phone = ? AND status = 'scheduled' ORDER BY COALESCE(start, '9999')"),

  // complaints
  insertComplaint: db.prepare("INSERT INTO complaints (id, phone, message, source, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)"),
  openComplaints:  db.prepare("SELECT * FROM complaints WHERE phone = ? AND status = 'open' ORDER BY created_at DESC"),
  allComplaints:   db.prepare("SELECT * FROM complaints WHERE phone = ? ORDER BY created_at DESC"),
  complaintById:   db.prepare("SELECT * FROM complaints WHERE id = ?"),
  resolveStmt:     db.prepare("UPDATE complaints SET status = 'resolved', resolved_at = ? WHERE id = ?"),

  // admin queries
  allOpen: db.prepare("SELECT * FROM complaints WHERE status = 'open' ORDER BY created_at DESC"),
  weeklyTotal: db.prepare("SELECT COUNT(*) AS count FROM complaints WHERE created_at >= ?"),
  weeklyResolved: db.prepare("SELECT COUNT(*) AS count FROM complaints WHERE created_at >= ? AND status = 'resolved'"),
  totalOpen: db.prepare("SELECT COUNT(*) AS count FROM complaints WHERE status = 'open'"),
  weeklyAvgTime: db.prepare(`
    SELECT AVG((julianday(resolved_at) - julianday(created_at)) * 24) AS avg_hours
    FROM complaints
    WHERE created_at >= ? AND status = 'resolved' AND resolved_at IS NOT NULL
  `),
  weeklyTopComplainers: db.prepare(`
    SELECT phone, COUNT(*) AS count
    FROM complaints WHERE created_at >= ?
    GROUP BY phone ORDER BY count DESC LIMIT 5
  `),

  // reminders
  taskCandidates: db.prepare(`
    SELECT t.id, t.phone, t.task AS label, t.due AS "when",
           COALESCE(u.timezone, 'Asia/Jakarta') AS timezone
    FROM tasks t LEFT JOIN users u ON t.phone = u.phone
    WHERE t.status = 'open' AND t.due IS NOT NULL AND t.reminded_at IS NULL
  `),
  meetingCandidates: db.prepare(`
    SELECT m.id, m.phone, m.title AS label, m.people, m.start AS "when",
           COALESCE(u.timezone, 'Asia/Jakarta') AS timezone
    FROM meetings m LEFT JOIN users u ON m.phone = u.phone
    WHERE m.status = 'scheduled' AND m.start IS NOT NULL AND m.reminded_at IS NULL
  `),
  markTask:    db.prepare("UPDATE tasks SET reminded_at = ? WHERE id = ?"),
  markMeeting: db.prepare("UPDATE meetings SET reminded_at = ? WHERE id = ?"),

  // purge
  purgeTasks: db.prepare(`
    DELETE FROM tasks
    WHERE COALESCE(completed_at, due) IS NOT NULL
      AND COALESCE(completed_at, due) < ?
  `),
  purgeMeetings: db.prepare(`
    DELETE FROM meetings
    WHERE start IS NOT NULL AND start < ?
  `),
  purgeComplaints: db.prepare(`
    DELETE FROM complaints
    WHERE resolved_at IS NOT NULL AND resolved_at < ?
  `),

  // conversation memory
  insertMessage:      db.prepare("INSERT INTO conversations (phone, role, content, created_at) VALUES (?, ?, ?, ?)"),
  recentMessages:     db.prepare("SELECT role, content FROM conversations WHERE phone = ? AND created_at >= ? ORDER BY id DESC LIMIT ?"),
  purgeConversations: db.prepare("DELETE FROM conversations WHERE created_at < ?"),
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function now() {
  return new Date().toISOString();
}

// Meetings store `people` as a JSON string. Parse on read.
function parseMeeting(row) {
  if (!row) return row;
  try { row.people = JSON.parse(row.people); } catch { row.people = []; }
  return row;
}

// ---------------------------------------------------------------------------
// Migrate from old JSON file (one-time, runs on first SQLite boot).
// ---------------------------------------------------------------------------
function migrateFromJson() {
  if (!existsSync(OLD_JSON)) return;

  let old;
  try {
    old = JSON.parse(readFileSync(OLD_JSON, "utf8"));
  } catch (err) {
    console.warn("⚠️  Could not read old otto-data.json for migration:", err.message);
    return;
  }

  const insertUser    = db.prepare("INSERT OR IGNORE INTO users (phone, name, timezone, created_at) VALUES (?, ?, ?, ?)");
  const insertTask    = db.prepare("INSERT OR IGNORE INTO tasks (id, phone, task, due, status, reminded_at, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const insertMeeting = db.prepare("INSERT OR IGNORE INTO meetings (id, phone, title, people, start, status, reminded_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const insertComplaint = db.prepare("INSERT OR IGNORE INTO complaints (id, phone, message, source, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

  const migrate = db.transaction(() => {
    let counts = { users: 0, tasks: 0, meetings: 0, complaints: 0 };

    for (const [phone, u] of Object.entries(old.users || {})) {
      insertUser.run(phone, u.name || null, u.timezone || "Asia/Jakarta", u.created_at || now());
      counts.users++;
    }
    for (const t of old.tasks || []) {
      // Ensure the user exists before inserting the task
      insertUser.run(t.phone, null, "Asia/Jakarta", t.created_at || now());
      insertTask.run(t.id, t.phone, t.task || "", t.due || null, t.status || "open", t.reminded_at || null, t.created_at || now(), t.completed_at || null);
      counts.tasks++;
    }
    for (const m of old.meetings || []) {
      insertUser.run(m.phone, null, "Asia/Jakarta", m.created_at || now());
      insertMeeting.run(m.id, m.phone, m.title || "", JSON.stringify(m.people || []), m.start || null, m.status || "scheduled", m.reminded_at || null, m.created_at || now());
      counts.meetings++;
    }
    for (const c of old.complaints || []) {
      insertUser.run(c.phone, null, "Asia/Jakarta", c.created_at || now());
      insertComplaint.run(c.id, c.phone, c.message || "", c.source || "keyword", c.status || "open", c.created_at || now(), c.resolved_at || null);
      counts.complaints++;
    }

    return counts;
  });

  const c = migrate();
  renameSync(OLD_JSON, OLD_JSON + ".migrated");
  console.log(`📦 Migrated otto-data.json → SQLite: ${c.users} users, ${c.tasks} tasks, ${c.meetings} meetings, ${c.complaints} complaints`);
}

migrateFromJson();

// ---------------------------------------------------------------------------
// Exported API — same signatures as the old JSON version.
// ---------------------------------------------------------------------------

// ---- users -----------------------------------------------------------------

export function getOrCreateUser(phone, { timezone = "Asia/Jakarta", name = null } = {}) {
  let row = sql.getUser.get(phone);
  if (!row) {
    sql.insertUser.run(phone, name, timezone, now());
    row = sql.getUser.get(phone);
    console.log(`👤 new user registered: ${phone}`);
  }
  return row;
}

export function setUserName(phone, name) {
  const u = getOrCreateUser(phone);
  sql.updateName.run(name, phone);
  u.name = name;
  return u;
}

// ---- tasks -----------------------------------------------------------------

export function addTask(phone, { task, due = null }) {
  const id = uid("t");
  const ts = now();
  sql.insertTask.run(id, phone, (task || "").trim(), due, ts);
  return { id, phone, task: (task || "").trim(), due, status: "open", reminded_at: null, created_at: ts };
}

export function listTasks(phone, { includeDone = false } = {}) {
  return includeDone ? sql.allTasks.all(phone) : sql.openTasks.all(phone);
}

export function completeTask(phone, match) {
  const needle = (match || "").trim();
  if (!needle) return null;

  // Try exact ID first.
  let row = sql.taskById.get(needle, phone);
  // Then substring match on task text.
  if (!row) row = sql.taskByText.get(phone, `%${needle.toLowerCase()}%`);
  if (!row) return null;

  const ts = now();
  sql.completeTask.run(ts, row.id);
  row.status = "done";
  row.completed_at = ts;
  return row;
}

// ---- meetings --------------------------------------------------------------

export function addMeeting(phone, { title, people = [], start = null }) {
  const id = uid("m");
  const ts = now();
  const peopleJson = JSON.stringify(Array.isArray(people) ? people : []);
  sql.insertMeeting.run(id, phone, (title || "").trim(), peopleJson, start, ts);
  return { id, phone, title: (title || "").trim(), people: Array.isArray(people) ? people : [], start, status: "scheduled", reminded_at: null, created_at: ts };
}

export function listMeetings(phone) {
  return sql.openMeetings.all(phone).map(parseMeeting);
}

// ---- complaints ------------------------------------------------------------

export function addComplaint(phone, { message, source = "keyword" }) {
  const id = uid("c");
  const ts = now();
  sql.insertComplaint.run(id, phone, (message || "").trim(), source, ts);
  return { id, phone, message: (message || "").trim(), source, status: "open", created_at: ts };
}

export function listComplaints(phone, { includeResolved = false } = {}) {
  return includeResolved ? sql.allComplaints.all(phone) : sql.openComplaints.all(phone);
}

export function resolveComplaint(complaintId) {
  const row = sql.complaintById.get(complaintId);
  if (!row) return null;
  const ts = now();
  sql.resolveStmt.run(ts, complaintId);
  row.status = "resolved";
  row.resolved_at = ts;
  return row;
}

// ---- conversation memory ---------------------------------------------------

// Append one message to a customer's conversation log.
// `role` must be 'user' (customer) or 'model' (bot) — these are Gemini's own
// role names, so stored rows pass straight into respondWithKnowledge's `history`
// with no translation needed.
export function saveMessage(phone, role, content) {
  const text = (content || "").trim();
  if (!phone || !text) return;
  sql.insertMessage.run(phone, role === "model" ? "model" : "user", text, now());
}

// Return recent history for a customer as [{ role, content }], OLDEST FIRST,
// capped at the last `limit` messages AND only those within the last
// `withinMinutes`. The recency window means a customer who returns hours or days
// later starts a fresh conversation instead of dragging stale context into a new
// question. Raise withinMinutes for longer-lived memory, or pass Infinity to
// ignore recency entirely.
export function getRecentHistory(phone, { limit = 6, withinMinutes = 180 } = {}) {
  if (!phone) return [];
  const ms = Number.isFinite(withinMinutes) ? withinMinutes * 60 * 1000 : Number.MAX_SAFE_INTEGER;
  const cutoff = new Date(Date.now() - ms).toISOString();
  const rows = sql.recentMessages.all(phone, cutoff, limit); // newest first
  return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
}

// ---- admin queries (used by admin commands in index.js) --------------------

export function allOpenComplaints() {
  return sql.allOpen.all();
}

export function weeklyStats() {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const total    = sql.weeklyTotal.get(weekAgo)?.count ?? 0;
  const resolved = sql.weeklyResolved.get(weekAgo)?.count ?? 0;
  const open     = sql.totalOpen.get()?.count ?? 0;
  const avgHours = sql.weeklyAvgTime.get(weekAgo)?.avg_hours ?? null;
  const topComplainers = sql.weeklyTopComplainers.all(weekAgo);

  return { total, resolved, open, avgResolutionHours: avgHours, topComplainers };
}

// ---- reminders (used by scheduler.js) --------------------------------------

export function getDueReminderCandidates() {
  const out = [];

  for (const t of sql.taskCandidates.all()) {
    out.push({ kind: "task", id: t.id, phone: t.phone, label: t.label, when: t.when, timezone: t.timezone });
  }
  for (const m of sql.meetingCandidates.all()) {
    let people = [];
    try { people = JSON.parse(m.people || "[]"); } catch { /* ignore */ }
    out.push({ kind: "meeting", id: m.id, phone: m.phone, label: m.label, people, when: m.when, timezone: m.timezone });
  }

  return out;
}

export function markReminded(kind, rowId) {
  const ts = now();
  const changes = kind === "task"
    ? sql.markTask.run(ts, rowId).changes
    : sql.markMeeting.run(ts, rowId).changes;
  return changes > 0;
}

// ---- retention / auto-cleanup ----------------------------------------------

const KEEP_PREVIOUS_MONTHS = 1;

function retentionCutoff(keepMonths = KEEP_PREVIOUS_MONTHS) {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - keepMonths, 1)).toISOString();
}

export function purgeOldData(keepMonths = KEEP_PREVIOUS_MONTHS) {
  const cutoff = retentionCutoff(keepMonths);

  const purge = db.transaction(() => {
    const t = sql.purgeTasks.run(cutoff).changes;
    const m = sql.purgeMeetings.run(cutoff).changes;
    const c = sql.purgeComplaints.run(cutoff).changes;
    const v = sql.purgeConversations.run(cutoff).changes;
    return { tasks: t, meetings: m, complaints: c, conversations: v };
  });

  const r = purge();
  const n = r.tasks + r.meetings + r.complaints + r.conversations;
  if (n > 0) {
    console.log(`🧹 purged ${r.tasks} task(s), ${r.meetings} meeting(s), ${r.complaints} complaint(s), ${r.conversations} message(s) before ${cutoff.slice(0, 10)}`);
  }
  return r;
}