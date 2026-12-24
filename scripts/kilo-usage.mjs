#!/usr/bin/env node
// Read token usage and wall time for Kilo Code (OpenCode-based) sessions straight from Kilo's local
// SQLite database, without exporting anything. Opens the database read-only and reads only numbers,
// ids, timestamps and (in `list`) a shortened session title. Message and code text are never printed.
//
//   node scripts/kilo-usage.mjs list [--dir <text>] [--max <n>]
//   node scripts/kilo-usage.mjs <session-id> [<session-id> ...]   (first one is the baseline)
//
// Database: --db <path>, else $KILO_DB, else ~/.local/share/kilo/kilo.db
// Requires Node.js 22.13+ (built-in node:sqlite).
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const defaultKiloDb = () => process.env.KILO_DB || join(homedir(), ".local", "share", "kilo", "kilo.db");

export async function openKiloDb(dbPath = defaultKiloDb()) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    throw new Error("this Node.js has no built-in node:sqlite; use Node 22.13 or newer.");
  }
  if (!existsSync(dbPath)) throw new Error(`Kilo database not found: ${dbPath} (pass --db <path>)`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  return { db, tables };
}

const colsOf = (db, t) => db.prepare(`PRAGMA table_info("${t.replaceAll('"', '""')}")`).all().map((c) => c.name);
const q = (s) => `"${s.replaceAll('"', '""')}"`;
const SESSION_COL = /^session_?id$/i;

function parseMaybe(v) {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (!(s.startsWith("{") || s.startsWith("["))) return v;
  try {
    return JSON.parse(s);
  } catch {
    return v;
  }
}
function toMs(v) {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  if (typeof v === "bigint") return toMs(Number(v));
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

function collect(node, acc, seen) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const x of node) collect(x, acc, seen);
    return;
  }
  const stamp = (v) => {
    const t = toMs(v);
    if (t !== undefined && Number.isFinite(t)) {
      acc.first = Math.min(acc.first, t);
      acc.last = Math.max(acc.last, t);
    }
  };
  const unitId = typeof node.id === "string" ? node.id : null;
  // Separate units: user turns (user messages), assistant records, model calls (step-finish parts).
  if (node.role === "user" && unitId && !seen.has(`user:${unitId}`)) {
    seen.add(`user:${unitId}`);
    acc.userTurns++;
  }
  if (node.type === "step-finish" && !(unitId && seen.has(`step:${unitId}`))) {
    if (unitId) seen.add(`step:${unitId}`);
    acc.steps++;
  }
  if (node.role === "user" || node.role === "assistant") {
    const t = node.time;
    if (t && typeof t === "object") {
      stamp(t.created);
      stamp(t.completed);
    }
  }
  const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const tk = node.tokens;
  if (node.role === "assistant" && tk && typeof tk === "object") {
    const key = typeof node.id === "string" ? node.id : null;
    const input = n(tk.input);
    const output = n(tk.output) + n(tk.reasoning);
    const cacheRead = n(tk.cache?.read);
    const cacheWrite = n(tk.cache?.write);
    if (input + output + cacheRead + cacheWrite > 0 && !(key && seen.has(key))) {
      if (key) seen.add(key);
      acc.input += input;
      acc.output += output;
      acc.cacheRead += cacheRead;
      acc.cacheWrite += cacheWrite;
      acc.cost += n(node.cost);
      acc.assistantRecords++;
      const created = toMs(node.time?.created);
      if (created !== undefined) acc.contexts.push([created, input + cacheRead + cacheWrite]);
      const model = node.modelID || node.model?.modelID;
      if (typeof model === "string") acc.models.add(model);
    }
    return; // step-finish parts below repeat the same numbers
  }
  if (node.type === "tool" && typeof node.tool === "string") {
    const st = node.state && typeof node.state === "object" ? node.state : {};
    const out = typeof st.output === "string" ? st.output.length : 0;
    const t = (acc.tools[node.tool] ||= { calls: 0, outputChars: 0 });
    t.calls++;
    t.outputChars += out;
    const fp = st.input && typeof st.input === "object" ? st.input.filePath || st.input.path : undefined;
    if (node.tool === "read" && typeof fp === "string") acc.reads.set(fp, (acc.reads.get(fp) || 0) + 1);
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "tokens") continue;
    if (v && typeof v === "object") collect(v, acc, seen);
  }
}

export function sessionUsage({ db, tables }, id) {
  const acc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, assistantRecords: 0, steps: 0, userTurns: 0, first: Infinity, last: -Infinity, models: new Set(), tools: {}, reads: new Map(), contexts: [] };
  const seen = new Set();
  let rows = 0;
  for (const t of tables) {
    const c = colsOf(db, t);
    const sc = c.find((x) => SESSION_COL.test(x));
    if (!sc) continue;
    for (const row of db.prepare(`SELECT * FROM ${q(t)} WHERE ${q(sc)} = ?`).iterate(id)) {
      rows++;
      let node = {};
      for (const [k, v] of Object.entries(row)) node[k] = parseMaybe(v);
      for (const k of ["data", "info"]) {
        const inner = node[k];
        if (inner && typeof inner === "object" && !Array.isArray(inner)) {
          node = { ...inner, ...Object.fromEntries(Object.entries(node).filter(([kk, vv]) => kk !== k && vv !== null && vv !== undefined)) };
        }
      }
      collect(node, acc, seen);
    }
  }
  if (!rows) return null;
  const total = acc.input + acc.output + acc.cacheRead + acc.cacheWrite;
  return {
    session: id,
    models: [...acc.models],
    // Units are reported separately; null = not observable in this session's rows.
    assistantRecords: acc.assistantRecords,
    modelCalls: acc.steps || null,
    userTurns: acc.userTurns || null,
    inputTokens: acc.input,
    cacheReadTokens: acc.cacheRead,
    cacheWriteTokens: acc.cacheWrite,
    outputTokens: acc.output,
    totalTokens: total,
    cost: Math.round(acc.cost * 10000) / 10000,
    wallSeconds: Number.isFinite(acc.first) && acc.last > acc.first ? Math.round((acc.last - acc.first) / 1000) : null,
    tokensPerAssistantRecord: acc.assistantRecords ? Math.round(total / acc.assistantRecords) : 0,
    tokensPerModelCall: acc.steps ? Math.round(total / acc.steps) : null,
    // Context on the first assistant record: includes system prompt, tools and rules, but also the task and any
    // carried-over history, so it is an upper bound on fixed overhead, not the overhead itself.
    firstTurnContext: acc.contexts.length ? acc.contexts.sort((a, b) => a[0] - b[0])[0][1] : null,
    lastTurnContext: acc.contexts.length ? acc.contexts.sort((a, b) => a[0] - b[0])[acc.contexts.length - 1][1] : null,
    tools: Object.fromEntries(
      Object.entries(acc.tools)
        .sort((x, y) => y[1].outputChars - x[1].outputChars)
        .map(([name, v]) => [name, { calls: v.calls, outputEstTokens: Math.round(v.outputChars / 4) }])
    ),
    rereads: [...acc.reads.entries()].filter(([, n]) => n > 1).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([file, times]) => ({ file, times }))
  };
}

export function listSessions({ db, tables }, { dirFilter, max = 10 } = {}) {
  const t = tables.find((x) => /^sessions?$/i.test(x));
  if (!t) throw new Error(`no session table found; tables: ${tables.join(", ")}`);
  const c = colsOf(db, t);
  const idc = c.find((x) => x === "id") || c[0];
  const titlec = c.find((x) => /title/i.test(x));
  const dirc = c.find((x) => /^(directory|dir|cwd|path|worktree)$/i.test(x));
  const timec = c.find((x) => /^time_?(updated|created)$/i.test(x)) || c.find((x) => /(updated|created)/i.test(x));
  const where = dirFilter && dirc ? `WHERE ${q(dirc)} LIKE ?` : "";
  const order = timec ? `ORDER BY ${q(timec)} DESC` : "";
  const stmt = db.prepare(`SELECT * FROM ${q(t)} ${where} ${order} LIMIT ${Math.max(1, Math.min(max, 100))}`);
  const rows = dirFilter && dirc ? stmt.all(`%${dirFilter}%`) : stmt.all();
  return rows.map((r) => ({
    id: r[idc],
    when: timec ? new Date(toMs(r[timec]) ?? 0).toISOString().replace("T", " ").slice(0, 19) + "Z" : "",
    title: titlec && typeof r[titlec] === "string" ? r[titlec].slice(0, 50) : ""
  }));
}

const fmt = (v) => (v === null || v === undefined ? "n/a" : typeof v === "number" ? v.toLocaleString("en-US") : String(v));
const pct = (a, b) => (typeof a !== "number" || typeof b !== "number" || !a ? "" : `${b - a > 0 ? "+" : ""}${(((b - a) / a) * 100).toFixed(1)}%`);

export function formatComparison(results) {
  const out = [];
  const keys = [["assistant records", "assistantRecords"], ["model calls", "modelCalls"], ["user turns", "userTurns"], ["input tokens", "inputTokens"], ["cache-read tokens", "cacheReadTokens"], ["cache-write tokens", "cacheWriteTokens"], ["output tokens", "outputTokens"], ["total tokens", "totalTokens"], ["tokens per record", "tokensPerAssistantRecord"], ["tokens per call", "tokensPerModelCall"], ["first-record context", "firstTurnContext"], ["last-record context", "lastTurnContext"], ["cost", "cost"], ["wall time (s)", "wallSeconds"]];
  const base = results[0];
  out.push("".padEnd(20) + results.map((r) => String(r.session).slice(0, 18).padStart(22)).join(""));
  out.push("model".padEnd(20) + results.map((r) => (r.models || []).join(",").slice(0, 20).padStart(22)).join(""));
  for (const [label, k] of keys) out.push(label.padEnd(20) + results.map((r, i) => (fmt(r[k]) + (i ? ` ${pct(base[k], r[k])}` : "")).padStart(22)).join(""));
  const toolNames = [...new Set(results.flatMap((r) => Object.keys(r.tools || {})))];
  if (toolNames.length) {
    out.push("tool calls / output (est. tokens):");
    for (const name of toolNames) out.push(`  ${name}`.padEnd(20) + results.map((r) => { const t = r.tools?.[name]; return (t ? `${t.calls} / ${fmt(t.outputEstTokens)}` : "-").padStart(22); }).join(""));
  }
  results.forEach((r, i) => {
    if (r.rereads?.length) out.push(`re-read files in run ${i + 1}: ${r.rereads.map((x) => `${x.file.split(/[\\/]/).filter(Boolean).slice(-2).join("/")} x${x.times}`).join(", ")}`);
  });
  for (const r of results) if (r.error) out.push(`${r.session}: ${r.error}`);
  if (results.length > 1) out.push("Negative % = less than the first session. Compare runs of the same task on the same model.");
  return out.join("\n");
}

async function main(argv) {
  const take = (name) => { const i = argv.indexOf(name); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
  const dbPath = take("--db") || defaultKiloDb();
  const dirFilter = take("--dir");
  const max = Number(take("--max") || 10);
  const jsonOut = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  if (!args.length || args[0] === "help") {
    console.log("Usage:\n  node scripts/kilo-usage.mjs list [--dir demo-homepage] [--max 10]\n  node scripts/kilo-usage.mjs <baseline-session-id> [<other-session-id> ...] [--json]");
    return;
  }
  const handle = await openKiloDb(dbPath);
  try {
    if (args[0] === "list") {
      for (const r of listSessions(handle, { dirFilter, max })) console.log(`${r.id}  ${r.when}  ${r.title}`);
      return;
    }
    const results = args.map((id) => sessionUsage(handle, id) || { session: id, error: "no rows for this session id" });
    console.log(jsonOut ? JSON.stringify(results, null, 2) : formatComparison(results));
  } finally {
    handle.db.close();
  }
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`error: ${e.message}`);
    process.exit(1);
  });
}
