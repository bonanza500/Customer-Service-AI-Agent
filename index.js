// Otto — Baileys version
// ------------------------------------------------------------------
// Talks to WhatsApp through the Baileys library (WebSocket connection
// to the Linked Devices / WhatsApp Web protocol). No webhooks, no
// ngrok, no Meta tokens. Pair once by scanning a QR with the dedicated
// number's WhatsApp app; the session is then saved to ./auth_info/ and
// reused on every restart.
//
// IMPORTANT: this is unofficial. WhatsApp may ban the bound account
// without notice. Use a dedicated number, not your personal one.

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  USyncQuery,
  USyncUser,
  isLidUser,
} from "baileys";
import { Boom } from "@hapi/boom";
import qrcode from "qrcode-terminal";
import "dotenv/config";

import { detectIntent, classifyComplaintLocal, respondWithKnowledge } from "./intent.js";
import { initKnowledge, closeKnowledge } from "./knowledge.js";
import {
  getOrCreateUser,
  addTask,
  listTasks,
  completeTask,
  addMeeting,
  listMeetings,
  addComplaint,
  listComplaints,
  resolveComplaint,
  allOpenComplaints,
  weeklyStats,
  getRecentHistory,
  saveMessage,
  purgeOldData,
} from "./db.js";
import { startReminderScheduler } from "./scheduler.js";

const DEFAULT_TZ = "Asia/Jakarta";

// Admin phone for complaint forwarding. Set ADMIN_PHONE in .env to the admin's
// WhatsApp number WITH country code, no plus sign (e.g. "6281234567890").
// Leave blank to disable forwarding.
const ADMIN_PHONE = (process.env.ADMIN_PHONE || "").replace(/[^0-9]/g, "");
const ADMIN_JID = ADMIN_PHONE ? `${ADMIN_PHONE}@s.whatsapp.net` : null;

if (ADMIN_PHONE) {
  console.log(`🔑 ADMIN_PHONE: "${ADMIN_PHONE}"`);
} else {
  console.warn("⚠️  ADMIN_PHONE not set in .env — admin commands disabled");
}

// Reconnect backoff counter. Module scope because startOtto() re-enters itself
// on a drop, and we want the delay to persist across those calls.
let reconnectAttempts = 0;

// The live socket + connection flag, read by the reminder scheduler. Baileys
// replaces the socket on every reconnect, so the scheduler reads the *current*
// one at fire time rather than capturing a (soon-stale) reference.
let currentSock = null;
let connected = false;

// LID → phone resolver. WhatsApp now identifies devices by an internal Linked
// Identity (LID) like "1234567890" instead of the actual phone number.
// Baileys syncs contacts on connect; each contact carries both the phone-based
// JID (id) and the LID (lid). We build a map here so handleIncomingMessage can
// translate LIDs back to real phone numbers for storage.
const lidToPhone = new Map();

// Pre-populate from .env LID_MAP. Format: "lid1:phone1,lid2:phone2,..."
// Example: LID_MAP=1234567890:628xxxxxxxxxx
// This is the reliable fallback — USync and contacts.upsert are kept as
// automatic resolvers, but they don't always return the phone number.
if (process.env.LID_MAP) {
  for (const pair of process.env.LID_MAP.split(",")) {
    const [lid, phone] = pair.split(":").map((s) => s.trim());
    if (lid && phone) {
      lidToPhone.set(lid, phone);
    }
  }
  console.log(`📇 LID_MAP loaded: ${lidToPhone.size} mapping(s) from .env`);
}

// Resolve the WhatsApp Web version to connect with.
// fetchLatestWaWebVersion() reads WhatsApp's live service worker (web.whatsapp.com)
// for the real current client revision. fetchLatestBaileysVersion() reads a
// maintainer-curated JSON in the Baileys repo, which can lag behind what WhatsApp
// is actually serving. Prefer the live value; fall back so a failed fetch (e.g.
// no network at boot) never blocks startup.
async function resolveWaVersion() {
  try {
    const r = await fetchLatestWaWebVersion({});
    if (r?.version) {
      console.log(`WA Web version (live): ${r.version.join(".")}`);
      return r.version;
    }
  } catch (err) {
    console.warn("Live WA version fetch failed, falling back:", err.message);
  }
  const r = await fetchLatestBaileysVersion();
  console.log(`WA Web version (fallback): ${r.version.join(".")}`);
  return r.version;
}

// ---------------------------------------------------------------------------
// Connect to WhatsApp.
// ---------------------------------------------------------------------------
async function startOtto() {
  // Persists auth credentials in ./auth_info/ across restarts.
  const { state, saveCreds } = await useMultiFileAuthState("auth_info");
  const version = await resolveWaVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    // fireInitQueries: default true. Previously disabled to suppress 408
    // timeout log noise, but it also disabled contact sync — which we need
    // for automatic LID → phone resolution. The timeout is non-fatal (Baileys
    // logs it but stays connected), so the log noise is an acceptable trade-off
    // vs having correct phone numbers for ALL customers.
    //
    // Connection tuning. The drops surface as a failed keep-alive, which DETECTS
    // an already-dead socket rather than causing it — so treat these as knobs to
    // turn if drops persist, not as a guaranteed cure.
    keepAliveIntervalMs: 30_000,
    connectTimeoutMs: 60_000,
    // We render the QR ourselves from the connection.update event below, so
    // don't ask Baileys to print it itself.
  });

  // Hand the live socket to the reminder scheduler (replaced on each reconnect).
  currentSock = sock;

  // Save credential changes immediately so reconnects work.
  sock.ev.on("creds.update", saveCreds);

  // Build LID → phone map from contact sync. Fires when fireInitQueries
  // triggers the post-connect contact sync.
  let contactDebugDone = false;
  sock.ev.on("contacts.upsert", (contacts) => {
    // One-time debug: log the first contact's keys so we can see what
    // fields Baileys actually provides (varies by version).
    if (!contactDebugDone && contacts.length) {
      const sample = contacts[0];
      console.log(`📇 contacts.upsert sample keys: ${Object.keys(sample).join(", ")}`);
      if (sample.lid || sample.lidJid) {
        console.log(`📇 sample lid: ${sample.lid || sample.lidJid}`);
      }
      contactDebugDone = true;
    }

    let added = 0;
    for (const c of contacts) {
      // Baileys versions use different field names — try both.
      const phoneJid = c.id || "";
      const lidJid = c.lid || c.lidJid || "";
      if (!phoneJid || !lidJid) continue;

      const phone = phoneJid.split("@")[0].split(":")[0];
      const lid = lidJid.split("@")[0].split(":")[0];
      if (phone && lid && phone !== lid) {
        lidToPhone.set(lid, phone);
        added++;
      }
    }
    if (added) console.log(`📇 LID map: ${lidToPhone.size} contact(s) resolved (+${added} new)`);
  });

  sock.ev.on("contacts.update", (updates) => {
    for (const c of updates) {
      const phoneJid = c.id || "";
      const lidJid = c.lid || c.lidJid || "";
      if (!phoneJid || !lidJid) continue;

      const phone = phoneJid.split("@")[0].split(":")[0];
      const lid = lidJid.split("@")[0].split(":")[0];
      if (phone && lid && phone !== lid) {
        lidToPhone.set(lid, phone);
      }
    }
  });

  // Connection lifecycle: QR on first pair, reconnect on transient drops,
  // give up if the account was logged out (someone unlinked Otto from the
  // phone's "Linked Devices" screen).
  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("\n📱 Scan this QR with the dedicated number's WhatsApp:");
      console.log("   (WhatsApp → Settings → Linked Devices → Link a device)\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      reconnectAttempts = 0; // healthy connection — reset the backoff
      connected = true;
      console.log("✅ Connected to WhatsApp as Otto");
    }

    if (connection === "close") {
      connected = false;
      const code = (lastDisconnect?.error instanceof Boom)
        ? lastDisconnect.error.output.statusCode
        : 0;
      const loggedOut = code === DisconnectReason.loggedOut;

      // Detach this dead socket's listeners before we build a new one.
      // startOtto() creates a fresh socket each time; without this, old sockets
      // and their handler closures pile up over a long-running process.
      sock.ev.removeAllListeners();

      if (loggedOut) {
        // Account was unlinked from the phone's Linked Devices screen.
        console.log("⚠️  Logged out. Delete the auth_info/ folder and restart to re-pair.");
        return;
      }

      // Transient drop. Reconnect with a small backoff so a fast-failing
      // connection can't spin into a tight loop (which itself risks a ban).
      // Note: each reconnect here still reaches "open" before dying, so this
      // counter resets and the delay stays at its minimum — the backoff only
      // ramps if connects start failing immediately.
      const delay = Math.min(30_000, 2_000 * 2 ** reconnectAttempts);
      reconnectAttempts++;
      console.log(`⚠️  Disconnected (code ${code}). Reconnecting in ${Math.round(delay / 1000)}s...`);
      setTimeout(startOtto, delay);
    }
  });

  // Incoming messages.
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    // DEBUG: log every raw event before any filter drops it, so a missing
    // message can't hide. Remove once routing is confirmed.
    for (const m of messages) {
      console.log(
        `🔎 RAW upsert type=${type} jid=${m.key?.remoteJid} fromMe=${m.key?.fromMe} ` +
        `hasMsg=${!!m.message} keys=${m.message ? Object.keys(m.message).join("|") : "none"}`
      );
    }

    if (type !== "notify") return;

    for (const msg of messages) {
      // Skip messages we sent ourselves and status broadcasts.
      if (!msg.message || msg.key.fromMe) continue;
      if (msg.key.remoteJid === "status@broadcast") continue;
      // Skip groups for now — Otto is 1:1.
      if (msg.key.remoteJid?.endsWith("@g.us")) continue;

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        "";
      if (!text) {
        await sock.sendMessage(msg.key.remoteJid, {
          text: "I can only handle text for now 🙂",
        });
        continue;
      }

      await handleIncomingMessage(sock, msg.key.remoteJid, text);
    }
  });
}

// ---------------------------------------------------------------------------
// Everything from here down is identical to the Cloud API version.
// intent.js and db.js are unchanged.
// ---------------------------------------------------------------------------

/**
 * Resolve a JID to a real phone number.
 *
 * Layer 1: lidToPhone map (populated by contacts.upsert — instant, free).
 * Layer 2: USyncQuery to WhatsApp server (async, ~100ms, but reliable).
 *          Tries for BOTH @lid JIDs and @s.whatsapp.net JIDs that might
 *          contain a LID masquerading as a phone number (a Baileys quirk).
 *
 * Results are cached (including "this raw IS the phone number") so the
 * USync call only happens once per unknown number. After that, instant.
 */
async function resolvePhone(sock, jid) {
  const raw = jid.split("@")[0].split(":")[0];

  // Fast path: already resolved (positive cache: LID→phone, or self: phone→phone).
  const cached = lidToPhone.get(raw);
  if (cached) return cached;

  // First time seeing this number — try USync to resolve.
  try {
    const userJid = isLidUser(jid) ? jid : `${raw}@lid`;
    const query = new USyncQuery()
      .withLIDProtocol()
      .withContactProtocol()
      .withUser(new USyncUser().withId(userJid));

    const result = await sock.executeUSyncQuery(query);

    if (result?.list?.length) {
      const entry = result.list[0];

      // The phone JID can appear in different fields depending on
      // query direction and Baileys version. Check all candidates.
      const candidates = [entry.id, entry.lid, entry.contact];

      for (const candidate of candidates) {
        if (!candidate || typeof candidate !== "string") continue;
        const num = candidate.split("@")[0].split(":")[0];
        // Must be a real, different number — not the LID we already have.
        if (num && num !== raw && num !== "undefined" && /^\d{7,15}$/.test(num)) {
          lidToPhone.set(raw, num);
          console.log(`📇 USync resolved: ${raw} → ${num}`);
          return num;
        }
      }

      // USync returned data but no usable phone found — log for debugging.
      console.warn(
        `📇 USync returned data but no phone found for ${raw}:`,
        JSON.stringify(entry, (_, v) => (typeof v === "object" && v?.type === "Buffer" ? "[Buffer]" : v)),
      );
    }
  } catch (err) {
    if (isLidUser(jid)) {
      console.warn(`📇 USync resolve failed for ${raw}:`, err?.message ?? err);
    }
  }

  // Mark raw as "self" so we don't retry USync next time.
  lidToPhone.set(raw, raw);
  return raw;
}

// Complaint acknowledgement — sent for both keyword- and AI-detected complaints.
const COMPLAINT_REPLY =
  `Terima kasih telah menghubungi kami. ` +
  `Kami memahami keluhan Anda dan mohon maaf atas ketidaknyamanan ini. ` +
  `Pesan Anda sudah kami catat dan akan segera ditindaklanjuti oleh tim kami. 🙏`;

async function sendComplaintReply(sock, jid, phone, text, source) {
  const row = addComplaint(phone, { message: text, source });
  console.log(`🚨 COMPLAINT [${source}] from ${phone} → saved ${row.id}`);

  // Reply to customer
  try {
    await sock.sendMessage(jid, { text: COMPLAINT_REPLY });
    console.log(`📤 Complaint reply sent to ${phone}`);
  } catch (err) {
    console.error(`Failed to send complaint reply to ${phone}:`, err.message);
  }

  // Forward to admin
  if (ADMIN_JID) {
    const ts = new Date().toLocaleString("id-ID", { timeZone: DEFAULT_TZ });
    const alert =
      `🚨 *Complaint masuk*\n` +
      `Dari: ${phone}\n` +
      `Waktu: ${ts}\n` +
      `Deteksi: ${source}\n` +
      `ID: ${row.id}\n\n` +
      `💬 "${text}"`;
    try {
      await sock.sendMessage(ADMIN_JID, { text: alert });
      console.log(`📤 Complaint alert forwarded to admin`);
    } catch (err) {
      // Non-fatal — customer already got their reply, admin just missed the ping.
      console.error(`Failed to forward complaint to admin:`, err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// Admin commands — only processed when sender === ADMIN_PHONE and text
// starts with "/". Lets the admin manage complaints directly from WhatsApp.
// ---------------------------------------------------------------------------

function timeSince(isoDate) {
  const diff = Date.now() - new Date(isoDate).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} menit lalu`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} jam lalu`;
  const days = Math.floor(hrs / 24);
  return `${days} hari lalu`;
}

async function handleAdminCommand(sock, jid, text) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  let reply;

  switch (cmd) {
    case "/help": {
      reply =
        `🤖 *Admin Commands*\n\n` +
        `/open — Daftar complaint yang belum resolved\n` +
        `/resolve <id> — Mark complaint selesai\n` +
        `/stats — Statistik 7 hari terakhir\n` +
        `/history <phone> — Riwayat complaint customer\n` +
        `/help — Tampilkan menu ini`;
      break;
    }

    case "/open": {
      const complaints = allOpenComplaints();
      if (!complaints.length) {
        reply = "✅ Tidak ada complaint yang terbuka.";
        break;
      }
      const lines = complaints.slice(0, 20).map((c, i) => {
        const age = timeSince(c.created_at);
        return `${i + 1}. *${c.id}*\n   📱 ${c.phone}\n   💬 ${c.message}\n   🕐 ${age}`;
      });
      reply = `📋 *Open Complaints (${complaints.length})*\n\n${lines.join("\n\n")}`;
      if (complaints.length > 20) reply += `\n\n_...dan ${complaints.length - 20} lainnya_`;
      break;
    }

    case "/resolve": {
      const id = parts[1];
      if (!id) {
        reply = "⚠️ Gunakan: /resolve <complaint_id>\nContoh: /resolve c_mqhscvxl54bg";
        break;
      }
      const resolved = resolveComplaint(id);
      if (!resolved) {
        reply = `❌ Complaint "${id}" tidak ditemukan atau sudah resolved.`;
      } else {
        reply = `✅ Complaint *${id}* dari ${resolved.phone} telah di-resolve.`;
      }
      break;
    }

    case "/stats": {
      const s = weeklyStats();
      const avgHrs =
        s.avgResolutionHours != null ? `${s.avgResolutionHours.toFixed(1)} jam` : "—";
      reply =
        `📊 *Statistik 7 Hari Terakhir*\n\n` +
        `Total complaint: ${s.total}\n` +
        `Resolved: ${s.resolved}\n` +
        `Masih open: ${s.open}\n` +
        `Rata-rata resolution time: ${avgHrs}`;

      if (s.topComplainers.length) {
        reply += `\n\n*Top Complainers:*`;
        reply += s.topComplainers
          .map((c, i) => `\n${i + 1}. ${c.phone} — ${c.count}x`)
          .join("");
      }
      break;
    }

    case "/history": {
      const targetPhone = parts[1];
      if (!targetPhone) {
        reply = "⚠️ Gunakan: /history <nomor_telepon>\nContoh: /history 628xxxxxxxxxx";
        break;
      }
      const history = listComplaints(targetPhone, { includeResolved: true });
      if (!history.length) {
        reply = `Tidak ada complaint dari ${targetPhone}.`;
        break;
      }
      const lines = history.slice(0, 15).map((c, i) => {
        const status = c.status === "resolved" ? "✅" : "🔴";
        const date = c.created_at.slice(0, 16).replace("T", " ");
        return `${i + 1}. ${status} *${c.id}* [${c.source}]\n   💬 ${c.message}\n   🕐 ${date}`;
      });
      reply = `📋 *History: ${targetPhone}* (${history.length} complaint)\n\n${lines.join("\n\n")}`;
      if (history.length > 15) reply += `\n\n_...dan ${history.length - 15} lainnya_`;
      break;
    }

    default:
      reply = `❓ Command tidak dikenal: ${cmd}\nKetik /help untuk daftar command.`;
  }

  try {
    await sock.sendMessage(jid, { text: reply });
    console.log(`🔧 Admin command: ${cmd}`);
  } catch (err) {
    console.error("Failed to send admin reply:", err.message);
  }
}

async function handleIncomingMessage(sock, jid, text) {
  // Resolve the JID to a real phone number. Baileys may pass a LID (Linked
  // Identity) instead of the actual phone — resolvePhone() checks the map
  // first, then falls back to a USyncQuery to WhatsApp's server.
  const phone = await resolvePhone(sock, jid);
  console.log(`📩 ${phone}: ${text}`);

  // ── Admin command? Route separately ────────────────────────────────────
  if (text.startsWith("/")) {
    console.log(`🔍 Admin check: phone="${phone}" ADMIN="${ADMIN_PHONE}" match=${phone === ADMIN_PHONE}`);
  }
  if (ADMIN_PHONE && phone === ADMIN_PHONE && text.startsWith("/")) {
    await handleAdminCommand(sock, jid, text);
    return;
  }

  const user = getOrCreateUser(phone, { timezone: DEFAULT_TZ });

  // Short preview of the user's message so a failure reply points at the exact
  // thing that didn't go through (useful if several messages are in flight).
  const preview = text.length > 60 ? text.slice(0, 60).trim() + "…" : text;

  // ── Step 0 — local keyword check (instant, free) ──────────────────────
  if (classifyComplaintLocal(text) === "Complaint") {
    await sendComplaintReply(sock, jid, phone, text, "keyword");
    return;
  }

  // ── Step 1 — Knowledge-based AI response ────────────────────────────
  let reply;

  try {
    // Pull recent conversation so follow-ups ("yang murah mana?", "berapa
    // harganya?") have context instead of being read in isolation.
    const history = getRecentHistory(phone, { limit: 6, withinMinutes: 180 });

    const result = await respondWithKnowledge(text, {
      timezone: user.timezone,
      history,
    });
    console.log(`🧠 AI response ready (history: ${history.length} msg)`);

    // Gemini backup: caught a complaint the keywords missed
    if (result.is_complaint) {
      await sendComplaintReply(sock, jid, phone, text, "ai");
      return;
    }

    reply = result.reply;

    // Persist this exchange so the next message remembers it. Only on success —
    // a failed (e.g. quota-blocked) turn isn't stored, so the fallback message
    // never pollutes future context.
    saveMessage(phone, "user", text);
    saveMessage(phone, "model", reply);
  } catch (err) {
    console.error("AI response failed:", err?.status ?? "", err?.message ?? err);
    reply = `⚠️ Maaf, saya tidak bisa memproses "${preview}" saat ini. Coba lagi sebentar ya.`;
  }

  console.log("💬 Otto:", reply.replace(/\n/g, " | "));

  try {
    await sock.sendMessage(jid, { text: reply });
    console.log(`📤 Replied to ${phone}`);
  } catch (err) {
    console.error(`Failed to send to ${phone}:`, err.message);
  }
}

function act(user, result) {
  const intent = (result.intent || "").toLowerCase();

  if (intent === "create_task") {
    const row = addTask(user.phone, { task: result.task, due: result.datetime_iso || null });
    console.log(`💾 saved task ${row.id}`);
    return result.reply || `Got it — saved "${row.task}".`;
  }

  if (intent === "create_meeting" || intent === "schedule_meeting" || intent.includes("meeting")) {
    const row = addMeeting(user.phone, {
      title: result.meeting_title || result.task,
      people: result.people || [],
      start: result.datetime_iso || null,
    });
    console.log(`💾 saved meeting ${row.id}`);
    return result.reply || `Scheduled "${row.title}".`;
  }

  if (intent === "complete_task" || intent.includes("complete") || intent.includes("done")) {
    const row = completeTask(user.phone, result.task);
    if (row) {
      console.log(`✅ completed task ${row.id}`);
      return `Nice — marked "${row.task}" as done. ✅`;
    }
    return `I couldn't find an open task matching that. Send "my tasks" to see what's open.`;
  }

  if (intent === "query" || intent.includes("query") || intent.includes("list") || intent.includes("agenda")) {
    return answerQuery(user, result.datetime_iso);
  }

  return result.reply || "Okay!";
}

function answerQuery(user, iso) {
  const tasks = listTasks(user.phone);
  const meetings = listMeetings(user.phone);

  if (iso) {
    const day = iso.slice(0, 10);
    const hour = iso.includes("T") ? iso.slice(11, 13) : null;
    const dTasks = tasks.filter((t) => (t.due || "").slice(0, 10) === day);
    const dMeetings = meetings.filter((m) => (m.start || "").slice(0, 10) === day);

    if (hour) {
      const atHour = (x) => x.includes("T") && x.slice(11, 13) === hour;
      const hTasks = dTasks.filter((t) => t.due && atHour(t.due));
      const hMeetings = dMeetings.filter((m) => m.start && atHour(m.start));
      if (hTasks.length || hMeetings.length) {
        return render(`At ${fmt(iso, user.timezone)}`, hTasks, hMeetings, user);
      }
      if (dTasks.length || dMeetings.length) {
        return `Nothing at ${fmt(iso, user.timezone)} specifically. Here's that day:\n\n` + render("", dTasks, dMeetings, user);
      }
      return "Nothing scheduled around then — you're free. 🎉";
    }

    if (dTasks.length || dMeetings.length) return render("", dTasks, dMeetings, user);
    return "Nothing on for that day. 🎉";
  }

  if (!tasks.length && !meetings.length) return "You're all clear — no open tasks or meetings. 🎉";
  return render("", tasks, meetings, user);
}

function render(header, tasks, meetings, user) {
  const lines = [];
  if (header) lines.push(`*${header}*`, "");
  if (tasks.length) {
    lines.push("📋 *Tasks:*");
    tasks.forEach((t, i) =>
      lines.push(`${i + 1}. ${t.task}${t.due ? ` — ${fmt(t.due, user.timezone)}` : ""}`));
  }
  if (meetings.length) {
    if (tasks.length) lines.push("");
    lines.push("📅 *Meetings:*");
    meetings.forEach((m, i) => {
      const who = (m.people?.length && !m.people.some((p) => m.title.toLowerCase().includes(p.toLowerCase())))
        ? ` with ${m.people.join(", ")}` : "";
      lines.push(`${i + 1}. ${m.title}${who}${m.start ? ` — ${fmt(m.start, user.timezone)}` : ""}`);
    });
  }
  return lines.join("\n");
}

function fmt(iso, tz) {
  try {
    const hasTime = iso.includes("T");
    const hasOffset = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso);
    if (hasOffset) {
      return new Date(iso).toLocaleString("en-US", {
        timeZone: tz, weekday: "short", month: "short", day: "numeric",
        ...(hasTime ? { hour: "numeric", minute: "2-digit" } : {}),
      });
    }
    return new Date((hasTime ? iso : iso + "T00:00:00") + "Z").toLocaleString("en-US", {
      timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
      ...(hasTime ? { hour: "numeric", minute: "2-digit" } : {}),
    });
  } catch {
    return iso;
  }
}

// ---------------------------------------------------------------------------
// Boot.
// ---------------------------------------------------------------------------
console.log("Otto starting...");

// Initialize database knowledge base first, then start WhatsApp.
initKnowledge()
  .then(() => {
    startOtto().catch((err) => {
      console.error("Fatal:", err);
      process.exit(1);
    });
  })
  .catch((err) => {
    console.warn("⚠️  Knowledge base unavailable:", err.message);
    console.warn("   Bot will run without database access.");
    // Start anyway — complaints + admin commands still work without DB knowledge.
    startOtto().catch((err) => {
      console.error("Fatal:", err);
      process.exit(1);
    });
  });

// Proactive reminders run independently of the connection lifecycle: started
// once here, the scheduler reads the current socket each tick and only fires
// when connected. (Reconnects don't restart it, so reminders never double up.)
startReminderScheduler({ getSock: () => (connected ? currentSock : null) });

// Housekeeping: drop tasks/meetings from months older than the retention window
// (current + previous calendar month, to keep a full month available for
// reporting) so the data file and the "my tasks" list stay clean. Runs once at
// boot and then daily. Pending, future, and undated items are never affected.
purgeOldData();
setInterval(() => purgeOldData(), 24 * 60 * 60 * 1000);