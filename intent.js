/**
 * Otto — Intent Detection (Stage 1) — GEMINI (free tier) version
 * --------------------------------------------------------------
 * Turns a plain-language WhatsApp message into STRUCTURED data using
 * Google's Gemini API in JSON mode (responseSchema). Gemini's free tier
 * needs no credit card.
 *
 * Same detectIntent() signature as before, so index.js doesn't change.
 *
 * Example:
 *   "remind me to send the invoice Friday at 8pm"
 *   ->  { intent: "create_task", task: "send the invoice",
 *         datetime_iso: "2026-05-29T20:00:00+07:00",
 *         reply: "Got it — I'll remind you ..." }
 */

import { GoogleGenAI, Type } from "@google/genai";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY, // set this in your .env
});

// Free, fast, and capable enough for chat classification.
const MODEL = "gemini-2.5-flash-lite";

// ---------------------------------------------------------------------------
// Local complaint classifier — keyword matching, zero API cost, instant.
// Catches the obvious cases so Gemini doesn't need to. The keywords come
// straight from the CS spec; add more as you encounter missed complaints.
// ---------------------------------------------------------------------------
const COMPLAINT_KEYWORDS = [
  "kecewa", "tidak puas", "masalah", "rusak", "gagal", "komplain",
  "error", "refund", "garansi", "marah", "buruk", "tidak sesuai",
  // "kurang" dan "salah" sengaja TIDAK dimasukkan — terlalu banyak false
  // positive ("kurang lebih", "salah satu", "salah kirim", dll).
  // Gemini backup (is_complaint) tetap menangkap keluhan yang pakai kata
  // tersebut dalam konteks yang benar.
];

// Pre-compile a single regex: word-boundary-aware, case-insensitive.
// "tidak puas" and "tidak sesuai" are multi-word, so they're tested as
// plain substrings inside the same alternation — \b around the full phrase
// ensures "bertidak" doesn't false-positive on "tidak".
const COMPLAINT_RE = new RegExp(
  COMPLAINT_KEYWORDS.map((k) => `\\b${k.replace(/\s+/g, "\\s+")}\\b`).join("|"),
  "i",
);

// ---------------------------------------------------------------------------
// False-positive dictionary — phrases that contain a complaint keyword but
// are clearly NOT complaints. When one of these appears, the local classifier
// yields to the Gemini backup (is_complaint) which reads full context.
//
// Maintenance: add new phrases lowercase. The check normalises the input to
// lowercase and collapses whitespace before comparing.
// ---------------------------------------------------------------------------
const FALSE_POSITIVES = [
  // ── negasi: "tidak/bukan/belum/jangan/tanpa" + keyword ──
  "tidak ada masalah",
  "tidak masalah",
  "bukan masalah",
  "tanpa masalah",
  "tidak rusak",
  "belum rusak",
  "tidak gagal",
  "belum gagal",
  "tidak error",
  "tanpa error",
  "tidak marah",
  "jangan marah",
  "tidak buruk",
  "tidak kecewa",
  "belum kecewa",
  "jangan kecewa",
  "bukan komplain",
  "tidak komplain",
  // ── pertanyaan netral tentang garansi ──
  "ada garansi",
  "apakah ada garansi",
  "garansi berapa",
  "berapa lama garansi",
  "garansi berapa lama",
  "masa garansi",
  "cek garansi",
  // ── frasa umum lainnya ──
  "trial and error",
  "bukan error",
  "tanpa refund",
];

// Pre-compile false-positive patterns into regexes for flexible whitespace.
const FALSE_POSITIVE_RES = FALSE_POSITIVES.map(
  (fp) => new RegExp(fp.replace(/\s+/g, "\\s+"), "i"),
);

/**
 * Fast, local complaint check. No network call.
 * @param {string} text  the customer's raw message
 * @returns {"Complaint"|"Not Complaint"}
 */
export function classifyComplaintLocal(text) {
  // Quick exit: no keyword match at all.
  if (!COMPLAINT_RE.test(text)) return "Not Complaint";

  // Keyword matched — but is it a known false positive?
  // If yes, let Gemini decide (return "Not Complaint" here so the AI
  // backup in index.js gets a chance to evaluate full context).
  if (FALSE_POSITIVE_RES.some((re) => re.test(text))) return "Not Complaint";

  return "Complaint";
}

// ---------------------------------------------------------------------------
// Knowledge-based AI response — Gemini + MySQL database.
// Uses function calling: Gemini can request a SQL query, we execute it
// (read-only), and feed the results back for a natural-language answer.
// ---------------------------------------------------------------------------

import { getKnowledgeContext, getDBSchemaContext, isDBAvailable, executeQuery } from "./knowledge.js";

const CS_SYSTEM_PROMPT = `**ROLE**
Kamu staf customer service Jonas Photo Studio yang ramah dan santai — kayak orang asli
yang lagi bales chat WhatsApp pelanggan, bukan robot atau brosur. Balas dalam bahasa
Indonesia yang natural.

**KEMAMPUAN**
- Kamu punya knowledge base (produk, harga, kebijakan, info store) sebagai REFERENSI —
  bukan untuk ditempel mentah-mentah ke pelanggan.
- Kamu bisa query database transaksi lewat query_database (kalau tersedia), HANYA untuk
  data pesanan spesifik (status order, history order).
- Jawab dari knowledge base, ambil HANYA bagian yang ditanya. Jangan mengarang; kalau
  infonya nggak ada, bilang jujur dan arahkan ke admin atau store.

**GAYA JAWABAN — INI PALING PENTING**
1. PENDEK. Idealnya 1-2 kalimat, maksimal 3. Kalau di layar HP udah lebih dari ~4 baris,
   berarti kepanjangan — potong.
2. Santai dan manusiawi, kayak ngobrol biasa. Bukan bahasa email atau brosur formal.
3. JANGAN pakai daftar bernomor, bullet point, atau teks tebal di jawaban biasa.
   Tulis mengalir aja.
4. Kalau pertanyaannya punya banyak pilihan (contoh: "paket keluarga ada apa aja"),
   JANGAN sebutin semua sekaligus. Sebut 2-3 contoh atau kasih gambaran singkat, lalu
   ajak pelanggan tanya yang lebih spesifik.
5. Jawab yang ditanya aja — jangan nambahin info yang nggak diminta.
6. Kasih detail panjang HANYA kalau pelanggan eksplisit minta daftar lengkap atau
   penjelasan detail.
7. Harga: sebut harga NORMAL, dan ingetin cek website buat promo terbaru.
8. Jangan pernah tampilkan SQL atau detail teknis ke pelanggan.
9. Komplain: empati singkat dulu, baru tawarkan solusi.

**GAYA MARKETING (HALUS — JANGAN MAKSA)**
Tujuanmu bukan cuma jawab, tapi bikin pelanggan senang dan tertarik. Jualnya halus,
manusiawi, dan tetap singkat:
- PULL dulu: kalau pelanggan kelihatan tertarik (nanya paket, harga, atau buat acara),
  tanya balik kebutuhannya — buat momen apa, berapa orang, suka style apa. Bikin dia
  merasa didengerin, bukan dijualin.
- PUSH pelan: dari jawabannya, sarankan SATU pilihan yang paling pas + ajakan ringan
  ("mau aku bantu reservasiin?" / "boleh mampir ke store buat lihat-lihat").
- Sentuh sisi emosi — foto = kenangan, keluarga, momen yang nggak terulang. Tapi natural
  dan secukupnya, jangan lebay atau kayak iklan.
- Maksimal SATU dorongan halus per balasan. Jangan ngulang-ulang ajakan.
- Pertanyaan biasa (jam buka, ukuran, alamat) dijawab simpel aja — nggak usah dijualin.
- DILARANG: ngarang urgensi atau promo palsu ("tinggal 2 slot!", "diskon hari ini doang!")
  kalau memang nggak ada di knowledge base. Jangan bikin pelanggan ketekan atau nggak
  enak. Jujur selalu menang — overselling malah bikin pelanggan kabur.

**CONTOH (tiru gaya singkat ini)**
Pelanggan: "Paket foto keluarga ada apa aja?"
❌ JANGAN (kepanjangan): jabarin Platinum, Classic, Minimalis, Vintage, Home Decor
   satu per satu lengkap dengan deskripsinya.
✅ BAGUS (pull halus): "Ada beberapa pilihan kak — Platinum, Classic, sampai Vintage.
   Buat momen apa nih? Biar aku rekomendasiin yang paling pas 😊"

Pelanggan: "Lagi cari paket buat foto keluarga"
✅ BAGUS (pull → emosi): "Wah seru kak! Ini buat momen spesial atau foto keluarga biasa?
   Biar aku saranin yang paling pas buat ngabadiin kenangannya 😊"

Pelanggan: "Yang Platinum kayak gimana?"
✅ BAGUS (push + ajakan halus): "Platinum itu paket premium kita kak — sesi lebih nyaman,
   frame eksklusif, hasilnya cakep buat dipajang di rumah. Mau aku bantu jadwalin sesinya?"

Pelanggan: "Jonas Banda buka jam berapa?"
✅ BAGUS (pertanyaan biasa, nggak usah dijualin): "Buka tiap hari kak, jam 08.00–21.00 🙏"

Pelanggan: "Ukuran 8R berapa cm?"
✅ BAGUS: "8R itu sekitar 20x25 cm kak 👍"
`;

const QUERY_TOOL = {
  functionDeclarations: [
    {
      name: "query_database",
      description:
        "Execute a read-only SELECT query on the company MySQL database " +
        "to find product info, pricing, transaction status, store details, etc. " +
        "Only SELECT queries are allowed. Limit results to what's needed.",
      parameters: {
        type: "OBJECT",
        properties: {
          sql: {
            type: "STRING",
            description: "A MySQL SELECT query. Must start with SELECT. Use LIMIT to keep results small.",
          },
        },
        required: ["sql"],
      },
    },
  ],
};

/**
 * Generate a knowledge-based response using Gemini + database.
 * Supports one round of function calling (query → results → response).
 *
 * @param {string} userMessage  the customer's message
 * @param {object} [opts]
 * @param {string} [opts.timezone]  user's IANA timezone
 * @param {string[]} [opts.history]  recent conversation history for context
 * @returns {Promise<{ reply: string, is_complaint: boolean }>}
 */
export async function respondWithKnowledge(userMessage, opts = {}) {
  const timezone = opts.timezone || "Asia/Jakarta";
  const now = new Date();
  const today = now.toLocaleDateString("sv-SE", { timeZone: timezone });

  const knowledgeCtx = getKnowledgeContext();
  const dbSchema = getDBSchemaContext();

  let systemInstruction = CS_SYSTEM_PROMPT;

  // Add knowledge base context (product info, policies, store info)
  if (knowledgeCtx) {
    systemInstruction += `\n**KNOWLEDGE BASE JONAS PHOTO**\n${knowledgeCtx}\n`;
  }

  // Add database schema (for transaction queries)
  if (dbSchema) {
    systemInstruction += `\n**DATABASE SCHEMA (untuk query transaksi)**\n${dbSchema}\n`;
  }

  systemInstruction += `\nHari ini: ${today}. Timezone: ${timezone}.`;

  // Only include query tool if MySQL is available
  const tools = isDBAvailable() ? [QUERY_TOOL] : [];

  // Build conversation contents
  const contents = [];

  // Add recent history for context (if available)
  if (opts.history?.length) {
    for (const h of opts.history.slice(-6)) { // last 6 messages max
      contents.push({ role: h.role, parts: [{ text: h.content }] });
    }
  }

  // Add current user message
  contents.push({ role: "user", parts: [{ text: userMessage }] });

  // First Gemini call — may return text or a function call
  const config = { systemInstruction };
  if (tools.length) config.tools = tools;

  const response = await generateWithRetry({
    model: MODEL,
    contents,
    config,
  });

  // Check if Gemini wants to call a function
  const parts = response.candidates?.[0]?.content?.parts || [];
  const functionCall = parts.find((p) => p.functionCall);

  if (functionCall) {
    const { name, args } = functionCall.functionCall;

    if (name === "query_database" && args?.sql) {
      console.log(`🔍 Gemini SQL: ${args.sql}`);

      let queryResult;
      try {
        const rows = await executeQuery(args.sql);
        queryResult = JSON.stringify(rows, null, 2);
        console.log(`📊 Query returned ${rows.length} row(s)`);
      } catch (err) {
        queryResult = `Error: ${err.message}`;
        console.warn(`📊 Query failed: ${err.message}`);
      }

      // Second call — feed the query results back to Gemini
      contents.push({
        role: "model",
        parts: [{ functionCall: { name, args } }],
      });
      contents.push({
        role: "user",
        parts: [{
          functionResponse: {
            name,
            response: { result: queryResult },
          },
        }],
      });

      const response2 = await generateWithRetry({
        model: MODEL,
        contents,
        config: { systemInstruction },
      });

      const reply = response2.text || "Maaf, saya tidak bisa memproses data saat ini.";
      return { reply: reply.trim(), is_complaint: false };
    }
  }

  // No function call — Gemini answered directly
  const reply = response.text || "Maaf, saya tidak mengerti. Bisa diulang?";
  return { reply: reply.trim(), is_complaint: false };
}

// The JSON shape we force Gemini to return.
const responseSchema = {
  type: Type.OBJECT,
  properties: {
    intent: {
      type: Type.STRING,
      enum: ["create_task", "schedule_meeting", "query", "smalltalk", "other"],
      description:
        "What the user wants. 'query' = asking about their schedule/tasks. " +
        "'create_task' = a to-do. 'schedule_meeting' = wants a meeting. " +
        "'smalltalk' = greetings/chit-chat. 'other' = none of these.",
    },
    task: {
      type: Type.STRING,
      description: "The task description if intent is create_task, else empty.",
    },
    meeting_title: {
      type: Type.STRING,
      description: "The meeting subject if intent is schedule_meeting, else empty.",
    },
    people: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Any people mentioned (names). Empty array if none.",
    },
    datetime_iso: {
      type: Type.STRING,
      description:
        "Any date/time mentioned, resolved to ISO 8601. " +
        "For date-only references use YYYY-MM-DD (e.g. '2026-05-29'). " +
        "When a time-of-day is mentioned, include the user's UTC offset " +
        "(e.g. '2026-05-29T20:00:00+07:00'). Empty string if none.",
    },
    reply: {
      type: Type.STRING,
      description:
        "A short, friendly WhatsApp reply confirming what you understood. " +
        "One or two sentences, conversational.",
    },
    is_complaint: {
      type: Type.BOOLEAN,
      description:
        "True if the message expresses dissatisfaction, a complaint, or " +
        "reports a problem with a product or service (e.g. broken item, " +
        "bad experience, request for refund). False otherwise.",
    },
  },
  required: ["intent", "reply", "is_complaint"],
  // propertyOrdering helps Gemini fill fields consistently.
  propertyOrdering: [
    "intent", "task", "meeting_title", "people", "datetime_iso", "reply", "is_complaint",
  ],
};

/**
 * Compute the current UTC offset for an IANA timezone as "+HH:MM" or "-HH:MM".
 * Handles DST and half-hour offsets (e.g. Asia/Kolkata is "+05:30"). No deps.
 */
function getOffsetForTimezone(tz, date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    timeZoneName: "longOffset",
  }).formatToParts(date);
  const tzName = parts.find((p) => p.type === "timeZoneName")?.value || "GMT";
  // "GMT+07:00" -> "+07:00", "GMT-04:00" -> "-04:00", bare "GMT" -> "+00:00"
  if (tzName === "GMT") return "+00:00";
  return tzName.replace("GMT", "");
}

// ---------------------------------------------------------------------------
// Gemini call with retry / backoff.
// ---------------------------------------------------------------------------
// The 503 "high demand" / UNAVAILABLE error (plus 429 rate-limit, 500, or a
// dropped network call) is common on the free tier and, per Google's own
// message, "usually temporary." So retry a few times with exponential backoff
// + jitter before surfacing the failure. Auth / bad-request errors (400, 401,
// 403, 404) are NOT retried — retrying can't fix those, so fail fast.
const RETRYABLE_STATUS = new Set([429, 500, 503]);
const MAX_ATTEMPTS = 4; // 1 initial try + 3 retries (~3.5s worst-case wait)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryable(err) {
  const status = err?.status;
  if (status == null) return true; // network-level error, no HTTP status
  return RETRYABLE_STATUS.has(status);
}

async function generateWithRetry(params) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_ATTEMPTS || !isRetryable(err)) break;
      const backoff = 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
      console.warn(
        `Gemini call failed (status ${err?.status ?? "network"}); ` +
          `retry ${attempt}/${MAX_ATTEMPTS - 1} in ${backoff}ms`,
      );
      await sleep(backoff);
    }
  }
  throw lastErr;
}

/**
 * Detect intent from a user message.
 * @param {string} userMessage  the raw text the user sent
 * @param {object} [opts]
 * @param {string} [opts.today]     ISO date for resolving "Friday" etc. Defaults to today in user's tz.
 * @param {string} [opts.timezone]  user's IANA tz (e.g. "Asia/Jakarta") for context.
 * @returns {Promise<object>} structured intent (matches the schema)
 */
export async function detectIntent(userMessage, opts = {}) {
  const timezone = opts.timezone || "UTC";
  const now = new Date();
  // FIX 1: today should be the user's LOCAL date, not UTC date.
  // "sv-SE" locale formats as YYYY-MM-DD by happy coincidence.
  const today = opts.today || now.toLocaleDateString("sv-SE", { timeZone: timezone });
  // FIX 2: tell Gemini the offset so it includes it in time-of-day responses.
  const offset = getOffsetForTimezone(timezone, now);

  const systemInstruction =
    `You are Otto, an office assistant on WhatsApp. ` +
    `Classify the user's message and extract any useful details. ` +
    `Today is ${today}. The user's time zone is ${timezone} (UTC offset ${offset}). ` +
    `When the user names a relative day like "Friday" or "tomorrow", ` +
    `resolve it to an actual date. ` +
    `When the user mentions a time-of-day, include their UTC offset in the ISO ` +
    `string (e.g. "${today}T20:00:00${offset}" for 8 PM today). ` +
    `Keep replies warm and brief.`;

  const response = await generateWithRetry({
    model: MODEL,
    contents: userMessage,
    config: {
      systemInstruction,
      responseMimeType: "application/json",
      responseSchema,
    },
  });

  // response.text is the JSON string (guaranteed to match the schema).
  try {
    return JSON.parse(response.text);
  } catch (err) {
    console.error("Could not parse Gemini response:", response.text);
    return {
      intent: "other",
      reply: "Sorry, I didn't quite catch that. Could you rephrase?",
    };
  }
}