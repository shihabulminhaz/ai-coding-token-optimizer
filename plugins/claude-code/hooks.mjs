#!/usr/bin/env node
// ai-coding-token-optimizer — Claude Code hooks adapter.
// One command handles PreToolUse and PostToolUse for the Bash and PowerShell tools; it reads the hook JSON on stdin
// and prints the hook JSON reply on stdout. It reuses the OpenCode v2 policy core (blockedReason,
// compact) so both hosts block and trim the same way.
//
// Contract (https://code.claude.com/docs/en/hooks):
// - PreToolUse  -> {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}
// - PostToolUse -> {"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":{stdout,stderr,interrupted,isImage}}}
//   updatedToolOutput must match the tool's output shape; a mismatch is ignored by Claude Code.
//
// Commands are never rewritten (no PowerShell fixups): only blocked with a reason, or their output trimmed.
// There is no read guard here, so nothing needs resetting on PostCompact.
// Fails open: any error -> no output, exit 0, normal permission flow.
import { appendFileSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SHELL = /^(Bash|PowerShell)$/;

// The shared core is loaded lazily: when it is missing or broken, the module still imports and
// `handle` returns null (the hooks fail open) instead of taking the whole session's hooks down.
let corePromise = null;
function loadCore() {
  corePromise ??= import("../opencode-v2/core.js").catch(() => null);
  return corePromise;
}
// Synchronous access for `handle`: a static import would throw at load time when core is broken.
let core = null;
try {
  core = await loadCore();
} catch {
  core = null;
}

// Per-project switches, same idea as the Kilo/OpenCode plugin's .kilo/* files.
function flags(cwd) {
  const has = (name) => Boolean(cwd) && existsSync(join(cwd, ".claude", name));
  return { allowInstall: has("allow-install"), noCompact: has("no-compact") };
}

export function handle(input, options = {}) {
  try {
    return handleInner(input, options);
  } catch {
    return null; // fail open: never break the host's permission flow
  }
}

function handleInner(input, options) {
  if (!core || typeof core.blockedReason !== "function") return null;
  const { blockedReason, compact, settings } = core;
  if (!input || typeof input !== "object") return null;
  const event = input.hook_event_name;
  if (!SHELL.test(String(input.tool_name || ""))) return null;
  const o = settings(options);
  const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
  const f = { ...flags(cwd), ...(options.flags || {}) };

  if (event === "PreToolUse") {
    const command = input.tool_input?.command;
    // allow-install lifts only the install/download rule, never dev-server or build rules.
    const why = blockedReason(command, { cwd, blockInstall: o.blockInstall && !f.allowInstall, blockDevServer: o.blockDevServer, blockBuild: o.blockBuild });
    if (!why) return null;
    record(options.statsFile, { t: new Date().toISOString(), s: input.session_id, blocked: 1 });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          `Blocked by ai-coding-token-optimizer: ${why}. Use a narrow check (one test file, a type check, a linter on changed files) ` +
          "or ask the user to run it. To allow it for this task, the user can create .claude/allow-install."
      }
    };
  }

  if (event === "PostToolUse") {
    if (!o.compact || f.noCompact) return null;
    const resp = input.tool_response;
    // A failed call arrives as a plain error string; leave it untouched so the error is seen in full.
    if (!resp || typeof resp !== "object" || Array.isArray(resp) || resp.isImage) return null;
    if (typeof resp.stdout !== "string" && typeof resp.stderr !== "string") return null;
    const copts = { maxLines: o.maxLines, head: o.head, tail: o.tail, middleHits: o.middleHits, maxChars: o.maxChars, sourceLines: o.sourceLines };
    const stdout = typeof resp.stdout === "string" ? compact(resp.stdout, { ...copts, command: input.tool_input?.command }) : resp.stdout;
    const stderr = typeof resp.stderr === "string" ? compact(resp.stderr, copts) : resp.stderr;
    const len = (a, b) => (typeof a === "string" ? a.length : 0) + (typeof b === "string" ? b.length : 0);
    record(options.statsFile, { t: new Date().toISOString(), s: input.session_id, before: len(resp.stdout, resp.stderr), after: len(stdout, stderr) });
    if (stdout === resp.stdout && stderr === resp.stderr) return null;
    // Same shape as the original: every other field (interrupted, isImage, ...) is kept as-is.
    return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: { ...resp, stdout, stderr } } };
  }
  return null;
}

// Optional local counter (`--stats <file.jsonl>`): one line per Bash output with its size before and
// after trimming, and one per blocked command. Local file only, no model calls; errors are ignored.
function record(file, row) {
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify(row) + "\n");
  } catch {}
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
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
  // Any failure -> no output, exit 0: the hook must never block the host.
  process.on("uncaughtException", () => process.exit(0));
  process.on("unhandledRejection", () => process.exit(0));
  readStdin()
    .then((raw) => {
      const out = handle(JSON.parse(raw), { statsFile: argValue("--stats") });
      if (out) process.stdout.write(JSON.stringify(out));
    })
    .catch(() => {})
    .finally(() => {
      process.exitCode = 0;
    });
}
