// knowledge.js — Knowledge base for CS Otto.
//
// Two data sources:
// 1. Knowledge files (./Knowledge/*.txt) — loaded into memory on startup.
//    Product info, policies, store info, etc. Passed to Gemini as context.
// 2. MySQL database (jpa_dummy) — queried on-demand for transaction data.
//    Order history, customer records, etc.
//
// Both are combined in respondWithKnowledge() in intent.js.

import mysql from "mysql2/promise";
import { readFileSync, readdirSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 1. Knowledge files — loaded into memory
// ---------------------------------------------------------------------------

let knowledgeContext = "";

function loadKnowledgeFiles() {
  // Try multiple possible locations for Knowledge folder
  const candidates = [
    join(__dirname, "Knowledge", "Knowledge"),
    join(__dirname, "Knowledge"),
  ];

  let knowledgeDir = null;
  for (const dir of candidates) {
    if (existsSync(dir)) {
      const files = readdirSync(dir).filter((f) => f.endsWith(".txt"));
      if (files.length > 0) {
        knowledgeDir = dir;
        break;
      }
    }
  }

  if (!knowledgeDir) {
    console.warn("⚠️  Knowledge folder not found — bot will run without product knowledge.");
    return;
  }

  const files = readdirSync(knowledgeDir)
    .filter((f) => f.endsWith(".txt"))
    .sort();

  const chunks = [];
  for (const file of files) {
    const content = readFileSync(join(knowledgeDir, file), "utf8");
    chunks.push(content);
  }

  knowledgeContext = chunks.join("\n\n");
  const totalKB = Math.round(Buffer.byteLength(knowledgeContext, "utf8") / 1024);
  console.log(`📚 Knowledge loaded: ${files.length} documents, ${totalKB}KB`);
}

export function getKnowledgeContext() {
  return knowledgeContext;
}

// ---------------------------------------------------------------------------
// 2. MySQL database — transaction/order queries
// ---------------------------------------------------------------------------

let pool = null;
let dbSchemaContext = "";

async function initMySQL() {
  const host = process.env.DB_HOST;
  if (!host) {
    console.warn("⚠️  DB_HOST not set — MySQL transaction queries disabled.");
    return;
  }

  pool = mysql.createPool({
    host,
    port: parseInt(process.env.DB_PORT || "3306"),
    user: process.env.DB_USER || "read_only",
    password: process.env.DB_PASS || "",
    database: process.env.DB_NAME || "jpa_dummy",
    connectionLimit: 3,
    connectTimeout: 15_000,
    waitForConnections: true,
  });

  // Test connection
  const conn = await pool.getConnection();
  conn.release();

  // Discover schema
  const [columns] = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_KEY, COLUMN_COMMENT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ?
     ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [process.env.DB_NAME || "jpa_dummy"],
  );

  const grouped = {};
  for (const row of columns) {
    if (!grouped[row.TABLE_NAME]) grouped[row.TABLE_NAME] = [];
    grouped[row.TABLE_NAME].push({
      column: row.COLUMN_NAME,
      type: row.DATA_TYPE,
      key: row.COLUMN_KEY || "",
      comment: row.COLUMN_COMMENT || "",
    });
  }

  // Build schema context for Gemini
  const lines = [];
  for (const [table, cols] of Object.entries(grouped)) {
    const colDefs = cols
      .map((c) => {
        let def = `${c.column} (${c.type}`;
        if (c.key === "PRI") def += ", PK";
        if (c.key === "MUL") def += ", FK";
        if (c.comment) def += `, ${c.comment}`;
        def += ")";
        return def;
      })
      .join(", ");
    lines.push(`${table}: ${colDefs}`);
  }
  dbSchemaContext = lines.join("\n");

  const tableCount = Object.keys(grouped).length;
  console.log(`📊 MySQL schema loaded: ${tableCount} tables`);
}

export function getDBSchemaContext() {
  return dbSchemaContext;
}

export function isDBAvailable() {
  return pool !== null;
}

// ---------------------------------------------------------------------------
// Safe query execution — SELECT only
// ---------------------------------------------------------------------------

const BLOCKED_KEYWORDS = [
  "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE",
  "TRUNCATE", "EXEC", "EXECUTE", "GRANT", "REVOKE",
];

export async function executeQuery(sql) {
  if (!pool) throw new Error("MySQL not connected");

  const upper = sql.trim().toUpperCase();
  if (!upper.startsWith("SELECT")) {
    throw new Error("Only SELECT queries are allowed");
  }
  for (const kw of BLOCKED_KEYWORDS) {
    if (new RegExp(`\\b${kw}\\b`).test(upper)) {
      throw new Error(`Blocked keyword: ${kw}`);
    }
  }

  try {
    const [rows] = await pool.query({ sql, timeout: 10_000 });
    return rows.slice(0, 50);
  } catch (err) {
    throw new Error(`Query failed: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Init + cleanup
// ---------------------------------------------------------------------------

export async function initKnowledge() {
  // Load knowledge files (sync, instant)
  loadKnowledgeFiles();

  // Connect to MySQL (async, may fail)
  try {
    await initMySQL();
  } catch (err) {
    console.warn(`⚠️  MySQL connection failed: ${err.message}`);
    console.warn("   Transaction queries will be unavailable.");
  }
}

export async function closeKnowledge() {
  if (pool) await pool.end();
}
