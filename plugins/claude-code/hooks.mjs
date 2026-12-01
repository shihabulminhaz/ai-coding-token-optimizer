#!/usr/bin/env node
// ai-coding-token-optimizer — Claude Code hooks adapter.
// One command handles PreToolUse and PostToolUse for the Bash tool; it reads the hook JSON on stdin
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
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BASH = /^Bash$/;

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
  if (!BASH.test(String(input.tool_name || ""))) return null;
  const o = settings(options);
  const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
  const f = { ...flags(cwd), ...(options.flags || {}) };

  if (event === "PreToolUse") {
    const command = input.tool_input?.command;
    // allow-install lifts only the install/download rule, never dev-server or build rules.
    const why = blockedReason(command, { cwd, blockInstall: o.blockInstall && !f.allowInstall, blockDevServer: o.blockDevServer, blockBuild: o.blockBuild });
    if (!why) return null;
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
    const copts = { maxLines: o.maxLines, head: o.head, tail: o.tail, middleHits: o.middleHits, maxChars: o.maxChars };
    const stdout = typeof resp.stdout === "string" ? compact(resp.stdout, copts) : resp.stdout;
    const stderr = typeof resp.stderr === "string" ? compact(resp.stderr, copts) : resp.stderr;
    if (stdout === resp.stdout && stderr === resp.stderr) return null;
    // Same shape as the original: every other field (interrupted, isImage, ...) is kept as-is.
    return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: { ...resp, stdout, stderr } } };
  }
  return null;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Any failure -> no output, exit 0: the hook must never block the host.
  process.on("uncaughtException", () => process.exit(0));
  process.on("unhandledRejection", () => process.exit(0));
  readStdin()
    .then((raw) => {
      const out = handle(JSON.parse(raw));
      if (out) process.stdout.write(JSON.stringify(out));
    })
    .catch(() => {})
    .finally(() => {
      process.exitCode = 0;
    });
}
