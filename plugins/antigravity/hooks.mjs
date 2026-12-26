#!/usr/bin/env node
// ai-coding-token-optimizer — Antigravity CLI (agy) hooks adapter.
// One command handles PreToolUse and PostToolUse; it reads the hook JSON on stdin and prints the
// reply JSON on stdout. Reuses the OpenCode v2 policy core so all hosts block and trim the same way.
//
// agy contract (agy builtin docs, hooks.md): payload keys are camelCase; PreToolUse may reply
// {decision: "allow"|"deny", reason, overwrite:{...args}}. PostToolUse cannot see the tool result,
// so long shell output is trimmed by rewriting the command to run through run.mjs.
//
// run_command: blocks installs/downloads and dev servers (node_modules borrowed from the main
//   checkout first when the lockfile matches), fixes Unix pipes for PowerShell, and runs the command
//   via run.mjs (compacts long output; a repeated identical failure is answered with a short note).
// read_file:   whole-file reads of lock files are refused, reads without an end line are capped at
//   readMaxLines, tiny ranges are widened to readMinLines, and an unchanged range read again within a
//   few calls is answered with a short note once (reading it again returns the full text).
// Per project, empty flag files in .agents/ (or .opencode/, .kilo/): allow-install, block-build,
// no-compact, no-read-guard. Options: env AI_CODING_TOKEN_OPTIMIZER_OPTIONS = JSON (same keys as
// the OpenCode plugin). Fails open: any error -> no output, exit 0.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK_FILE, blockedReason, commandDir, ensureNodeModules, psFix, settings } from "../opencode-v2/core.js";

const RUN = join(dirname(fileURLToPath(import.meta.url)), "run.mjs").replace(/\\/g, "/");

// agy's sandbox (Auto mode, --sandbox) stops a command from reading files outside the workspace, so run.mjs
// may be unreadable there, and the hook is not told which mode is on. The shell checks first and otherwise
// runs the original command untrimmed: losing the trimming is fine, losing the command is not.
export function wrap(command, runner, { win = process.platform === "win32", workspaces = [], run = RUN } = {}) {
  const norm = (p) => { const q = resolve(p).replace(/\\/g, "/").replace(/\/+$/, ""); return win ? q.toLowerCase() : q; };
  const inside = workspaces.some((w) => typeof w === "string" && w && norm(run).startsWith(norm(w) + "/"));
  if (inside) return runner;
  return win
    ? `if (Get-Content -LiteralPath '${run.replace(/'/g, "''")}' -TotalCount 1 -ErrorAction SilentlyContinue) { ${runner} } else {\n${command}\n}`
    : `if head -n 1 "${run}" >/dev/null 2>&1; then ${runner}; else\n${command}\nfi`;
}

const STATE_DIR = join(tmpdir(), "ai-coding-token-optimizer-agy");

function flags(cwd) {
  const has = (name) => Boolean(cwd) && [".agents", ".opencode", ".kilo"].some((d) => existsSync(join(cwd, d, name)));
  return { allowInstall: has("allow-install"), blockBuild: has("block-build"), noCompact: has("no-compact"), noReadGuard: has("no-read-guard") };
}

export function envOptions() {
  try { return JSON.parse(process.env.AI_CODING_TOKEN_OPTIMIZER_OPTIONS || "{}"); } catch { return {}; }
}

// Optional activity log (numbers only, no output text): options.logFile = "<absolute path>.jsonl".
export function record(entry, options = envOptions()) {
  const file = options?.logFile;
  if (typeof file !== "string" || !isAbsolute(file)) return;
  try { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, JSON.stringify({ t: Date.now(), host: "agy", ...entry }) + "\n"); } catch {}
}

const stateFile = (conv) => join(STATE_DIR, `${String(conv || "default").replace(/[^\w.-]/g, "_")}.json`);
export function loadState(conv) {
  try { return JSON.parse(readFileSync(stateFile(conv), "utf8")); } catch { return { calls: 0, reads: {}, noted: null, failures: {} }; }
}
export function saveState(conv, s) {
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(stateFile(conv), JSON.stringify(s)); } catch {}
}

// File identity = mtime + size + content hash (an edit that keeps mtime and size still counts).
function fileId(abs) {
  try {
    const st = statSync(abs);
    if (st.size > 4 * 1024 * 1024) return null; // no safe identity without hashing: never dedupe
    const hash = createHash("sha1").update(readFileSync(abs)).digest("hex");
    return `${st.mtimeMs}:${st.size}:${hash}`;
  } catch { return null; }
}

function readRange(args, o) {
  const start = Number.isFinite(args.StartLine) && args.StartLine > 0 ? args.StartLine : 1;
  const end = Number.isFinite(args.EndLine) && args.EndLine >= start ? args.EndLine : start + (o.readMaxLines > 0 ? o.readMaxLines : 2000) - 1;
  return { start, end };
}

export function handle(input, options = {}) {
  if (!input || typeof input !== "object") return null;
  const event = input.hookEventName;
  const tool = String(input.toolCall?.name || "");
  const args = input.toolCall?.args && typeof input.toolCall.args === "object" ? input.toolCall.args : {};
  const all = { ...envOptions(), ...options };
  const o = settings(all);
  const log = (entry) => record(entry, all);
  const cwd = typeof input.cwd === "string" ? input.cwd : input.workspacePaths?.[0];
  const f = { ...flags(cwd), ...(options.flags || {}) };
  const conv = input.conversationId;

  if (event === "PreToolUse" && tool === "run_command") {
    const command = args.CommandLine;
    if (typeof command !== "string" || !command.trim() || command.includes(RUN)) return null;
    let deps = null;
    if (o.linkNodeModules) {
      deps = ensureNodeModules(commandDir(command, cwd));
      if (deps === "linked") log({ kind: "node-modules-linked" });
    }
    const why = blockedReason(command, { cwd, blockInstall: o.blockInstall && !f.allowInstall, blockDevServer: o.blockDevServer, blockBuild: o.blockBuild || f.blockBuild });
    if (why) {
      log({ kind: "blocked", why });
      const tail = deps === "linked" || deps === "present"
        ? " node_modules is ready in this folder" + (deps === "linked" ? " (linked from the main checkout, identical lockfile)" : "") + ". Do not install anything: run your check directly (for example `npx tsc --noEmit`)."
        : deps === "lock-differs" || deps === "no-source"
          ? " node_modules is missing here and cannot be borrowed. Do not retry installs: finish the code change, skip local checks, and say in your report that dependencies must be installed by the owner (CI will still check the PR)."
          : " Dependencies are already installed; use what the project has (for example `npx tsc --noEmit` or `npx eslint <changed files>`). If a new package is truly needed, stop and ask the user.";
      return { decision: "deny", reason: `Blocked by ai-coding-token-optimizer (${why}).${tail}` };
    }
    if (!o.compact || f.noCompact) {
      const fixed = o.fixPowerShell && process.platform === "win32" ? psFix(command) : command;
      return fixed === command ? null : { decision: "allow", overwrite: { CommandLine: fixed } };
    }
    const fixed = o.fixPowerShell && process.platform === "win32" ? psFix(command) : command;
    const b64 = Buffer.from(fixed, "utf8").toString("base64");
    const runner = `node "${RUN}" ${String(conv || "default").replace(/[^\w.-]/g, "_")} ${b64}`;
    return { decision: "allow", overwrite: { CommandLine: wrap(fixed, runner, { workspaces: Array.isArray(input.workspacePaths) ? input.workspacePaths : [] }) } };
  }

  if (tool === "read_file" && o.readGuard && !f.noReadGuard && typeof args.Path === "string") {
    const abs = isAbsolute(args.Path) ? args.Path : resolve(cwd || ".", args.Path);
    if (event === "PreToolUse") {
      const whole = !Number.isFinite(args.EndLine);
      if (LOCK_FILE.test(args.Path) && whole) {
        log({ kind: "lockfile-read-blocked" });
        return { decision: "deny", reason: "Blocked by ai-coding-token-optimizer: lock files are huge and rarely useful whole. Search them for the package name instead, or read a small line range." };
      }
      const overwrite = {};
      if (whole && o.readMaxLines > 0) overwrite.EndLine = (Number.isFinite(args.StartLine) && args.StartLine > 0 ? args.StartLine : 1) + o.readMaxLines - 1;
      else if (!whole && Number.isFinite(args.StartLine) && args.EndLine - args.StartLine + 1 < o.readMinLines) overwrite.EndLine = args.StartLine + o.readMinLines - 1;
      const { start, end } = readRange({ ...args, ...overwrite }, o);
      const s = loadState(conv);
      s.calls = (s.calls || 0) + 1;
      const key = `${abs}|${start}|${end}`;
      const id = fileId(abs);
      const earlier = id && (s.reads[abs] || []).find((r) => r.id === id && r.start <= start && r.end >= end
        && s.calls - r.call <= o.dedupeWithinCalls && Date.now() - r.at <= o.dedupeWithinMs);
      const asked = s.noted === key;
      s.noted = earlier && !asked ? key : null;
      saveState(conv, s);
      if (earlier && !asked) {
        log({ kind: "read-deduped", lines: end - start + 1 });
        return { decision: "deny", reason: "[ai-coding-token-optimizer] This range of the file is unchanged since you read it a few steps ago; that text is already in your context, so it was not sent again. If you no longer have it (for example after a summary), read the same range again and the full text will be returned." };
      }
      if (overwrite.EndLine) log({ kind: whole ? "read-capped" : "read-widened", toLines: overwrite.EndLine - (Number.isFinite(args.StartLine) && args.StartLine > 0 ? args.StartLine : 1) + 1 });
      return Object.keys(overwrite).length ? { decision: "allow", overwrite } : null;
    }
    if (event === "PostToolUse" && !input.error) {
      // Remember only reads that succeeded, with the range that was actually requested.
      const { start, end } = readRange(args, o);
      const id = fileId(abs);
      if (!id) return null;
      const s = loadState(conv);
      const list = (s.reads[abs] || []).concat({ start, end, id, call: s.calls || 0, at: Date.now() });
      s.reads[abs] = list.slice(-8);
      saveState(conv, s);
    }
    return null;
  }
  return null;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

// Real paths on both sides: through a symlinked folder argv[1] and import.meta.url differ, and a plain
// comparison would silently turn the hook off.
function isMain() {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  readStdin()
    .then((raw) => {
      const out = handle(JSON.parse(raw));
      process.stdout.write(JSON.stringify(out ?? (JSON.parse(raw).hookEventName === "PreToolUse" ? { decision: "allow" } : {})));
    })
    .catch(() => {})
    .finally(() => { process.exitCode = 0; });
}
