// scheduler.js — Otto's proactive reminders.
//
// Otto stores tasks (with a `due`) and meetings (with a `start`) but, until
// now, never told you about them — it only answered when YOU messaged first.
// This module polls the store on a timer and sends a WhatsApp reminder when an
// item's time arrives.
//
// Design notes:
//  - Runs ONCE for the whole process (started from index.js boot) and reads the
//    *current* socket each tick via getSock(), because Baileys replaces the
//    socket on every reconnect — a captured reference would go stale and the
//    reminders would silently stop.
//  - Never calls Gemini (it only reads stored items and sends), so it works
//    fine even on the throttled free tier.
//  - Firing is idempotent: each item is marked reminded after it fires (see
//    db.js markReminded), so a 60s poll can't re-send the same reminder.
//  - It only matters while the process is actually running. On a desktop that
//    sleeps, reminders fire late or not at all — this wants an always-on host.

import { getDueReminderCandidates, markReminded } from "./db.js";

// --- tunables ---------------------------------------------------------------
const POLL_MS = 60_000;                       // check this often (≤ this much late)
const DEFAULT_HOUR = 9;                       // date-only items ("remind me Friday")
const LATE_LABEL_MS = 2 * 60_000;             // fired later than this → label "missed"
const CATCHUP_GRACE_MS = 24 * 60 * 60 * 1000; // older than this → suppress instead of
                                              // dumping a backlog after a long outage.
                                              // Set to Infinity to always fire; lower
                                              // it to drop stale reminders sooner.
const LEAD_MS = { task: 0, meeting: 0 };      // fire this long BEFORE the time, e.g. set
                                              // meeting: 30 * 60_000 for "30 min before".

const pad = (n) => String(n).padStart(2, "0");

// Current UTC offset ("+07:00") for an IANA tz at a given instant. Mirrors the
// helper in intent.js; handles DST and half-hour zones, no dependency.
function offsetForTz(tz, date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    timeZoneName: "longOffset",
  }).formatToParts(date);
  const name = parts.find((p) => p.type === "timeZoneName")?.value || "GMT";
  return name === "GMT" ? "+00:00" : name.replace("GMT", "");
}

// Resolve a stored date/datetime string + the user's tz to an epoch-ms instant:
//  - has time AND offset -> parse as-is (the offset is authoritative)
//  - has time, NO offset -> interpret the wall-clock time in the user's tz
//  - date only           -> DEFAULT_HOUR local to the user's tz on that date
function resolveFireMs(when, tz) {
  const hasTime = when.includes("T");
  const hasOffset = /[zZ]|[+-]\d{2}:?\d{2}$/.test(when);

  if (hasTime && hasOffset) return new Date(when).getTime();

  if (hasTime) {
    // Use a rough instant to pick the right offset for that date, then re-parse.
    const rough = new Date(when + "Z");
    return new Date(when + offsetForTz(tz, rough)).getTime();
  }

  const dateStr = when.slice(0, 10);
  const wall = `${dateStr}T${pad(DEFAULT_HOUR)}:00:00`;
  const rough = new Date(wall + "Z");
  return new Date(wall + offsetForTz(tz, rough)).getTime();
}

function fmtWhen(ms, hasTime, tz) {
  try {
    return new Date(ms).toLocaleString("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(hasTime ? { hour: "numeric", minute: "2-digit" } : {}),
    });
  } catch {
    return "";
  }
}

function buildMessage(item, fireMs, lateMs) {
  const hasTime = item.when.includes("T");
  const timeStr = fmtWhen(fireMs, hasTime, item.timezone);
  const missed = lateMs > LATE_LABEL_MS;

  if (item.kind === "meeting") {
    const named =
      item.people?.length &&
      !item.people.some((p) => item.label.toLowerCase().includes(p.toLowerCase()));
    const body = `${item.label}${named ? ` with ${item.people.join(", ")}` : ""}`;
    return missed
      ? `⏰ *Missed meeting reminder* (${timeStr}): ${body}`
      : `⏰ *Meeting reminder:* ${body}${timeStr ? ` — ${timeStr}` : ""}`;
  }

  // task
  return missed
    ? `⏰ *Missed reminder* (${timeStr}): ${item.label}`
    : `⏰ *Reminder:* ${item.label}`;
}

async function tick(getSock) {
  const candidates = getDueReminderCandidates();
  if (!candidates.length) return;

  const now = Date.now();

  for (const item of candidates) {
    let fireMs;
    try {
      fireMs = resolveFireMs(item.when, item.timezone) - (LEAD_MS[item.kind] || 0);
    } catch {
      continue; // unparseable date — leave it, don't crash the loop
    }
    if (Number.isNaN(fireMs)) continue;
    if (now < fireMs) continue; // not due yet

    const lateMs = now - fireMs;

    // Missed during a long outage — suppress so we don't dump a backlog.
    if (lateMs > CATCHUP_GRACE_MS) {
      console.log(`⏰ suppressing stale ${item.kind} ${item.id} (was due ${item.when})`);
      markReminded(item.kind, item.id);
      continue;
    }

    const sock = getSock();
    if (!sock) continue; // not connected right now — retry next tick, don't mark

    const jid = `${item.phone}@s.whatsapp.net`;
    const text = buildMessage(item, fireMs, lateMs);

    try {
      await sock.sendMessage(jid, { text });
      // Send-then-mark: prefer a rare repeat over a silently missed reminder.
      markReminded(item.kind, item.id);
      console.log(`⏰ reminded ${item.phone} about ${item.kind} ${item.id}`);
    } catch (err) {
      // Send failed — leave it un-marked so the next tick retries.
      console.error(`⏰ reminder send failed for ${item.id}:`, err?.message ?? err);
    }
  }
}

/**
 * Start the reminder loop. Call this ONCE.
 * @param {object}    opts
 * @param {() => any} opts.getSock  returns the live, connected socket, or null.
 */
export function startReminderScheduler({ getSock }) {
  console.log(`⏰ reminder scheduler running (every ${POLL_MS / 1000}s)`);
  // Guard each run so one bad tick can never kill the timer.
  setInterval(() => {
    tick(getSock).catch((err) => console.error("⏰ scheduler tick error:", err));
  }, POLL_MS);
}
