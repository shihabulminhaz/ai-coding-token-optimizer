// ai-coding-token-optimizer — Kilo Code / OpenCode plugin (managed file; `uninstall` removes it).
// Loaded automatically from .kilo/plugin/ at agent start. Restart/reload the agent after changes.
//
// Shell (bash) tool:
//   1. Blocks package installs and dev servers (full builds are allowed by default; create
//      .kilo/block-build to opt into blocking builds).
//   2. Compacts long command output: strips ANSI codes, collapses repeated lines, keeps the head,
//      the tail and error-looking lines from the middle.
// Read tool (read guard):
//   3. Widens very small line ranges to 250 lines, so a large file is not walked in many slices.
//   4. When an unchanged file range is read again within the last 12 tool calls, returns a short
//      note instead of the same text. Reading the same range again right after the note returns the
//      full text, so the agent can never get stuck. Tracking resets when the session is compacted.
//   5. Refuses whole-file reads of lock files (search them instead).
// It never changes files and never touches edit/search tools.
//
// Allow installs/downloads for one task: create the empty file .kilo/allow-install (delete it after).
// Opt into blocking build commands: create .kilo/block-build.
// Turn compaction off: create .kilo/no-compact. Turn the read guard off: create .kilo/no-read-guard.
// Disable everything: delete this file.
// Activity (numbers only, no output text) is appended to .kilo/token-optimizer-log.jsonl.
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";

// Command policy and output compaction are shared with the OpenCode 2.x plugin, so both hosts get the
// same fixes (quoted text ignored, nested shells, npx downloads, whole error blocks kept). The
// installer copies them next to this plugin and rewrites this import path.
import { PolicyError, blockedReason as sharedBlockedReason, compact as sharedCompact, deliveredReadRange, failOpen, readRange, readRangeCovered } from "../opencode-v2/core.js";

const READ_MIN_LINES = 250;
const DEDUPE_WITHIN_CALLS = 12; // tool calls; covers a read->grep->edit->test cycle before context pruning
const DEDUPE_WITHIN_MS = 10 * 60 * 1000;
const MIN_DEDUPE_CHARS = 1500;
const LOCK_FILE = /(^|[\\/])(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|uv\.lock)$/i;

function blockedReason(command, { blockInstall = true, blockBuild = false, cwd } = {}) {
  return sharedBlockedReason(command, { cwd, blockInstall, blockBuild });
}

function compact(text, command) {
  return sharedCompact(text, { maxLines: 80, head: 25, tail: 40, command });
}

export const AiCodingTokenOptimizer = failOpen(async ({ directory } = {}) => {
  const root = directory || process.cwd();
  const kiloDir = join(root, ".kilo");
  // Per session: tool-call counter, recent read ranges per file, and the last range answered with a note.
  const sessions = new Map();
  const pendingReads = new Map();
  const sessionState = (id) => {
    const key = id || "default";
    if (!sessions.has(key)) sessions.set(key, { calls: 0, reads: new Map(), noted: null });
    return sessions.get(key);
  };
  const record = async (entry) => {
    try {
      await mkdir(kiloDir, { recursive: true });
      await appendFile(join(kiloDir, "token-optimizer-log.jsonl"), JSON.stringify({ t: Date.now(), ...entry }) + "\n", "utf8");
    } catch {}
  };
  return {
    event: failOpen(async ({ event } = {}) => {
      // After a summary/compaction the earlier reads are no longer in context: forget them.
      if (typeof event?.type === "string" && event.type.includes("compact")) {
        const id = event.properties?.sessionID;
        if (id) sessions.delete(id);
        else sessions.clear();
      }
    }),
    "tool.execute.before": failOpen(async (input, output) => {
      const state = sessionState(input?.sessionID);
      state.calls++;
      if (input?.tool === "read") {
        const args = output?.args;
        const filePath = args?.filePath ?? args?.path;
        if (!args || typeof filePath !== "string" || existsSync(join(kiloDir, "no-read-guard"))) return;
        if (LOCK_FILE.test(filePath) && !Number.isFinite(args.limit)) {
          await record({ kind: "lockfile-read-blocked", session: input.sessionID });
          throw new PolicyError(
            "Blocked by ai-coding-token-optimizer: lock files are huge and rarely useful whole. " +
              "Search them for the package name instead (grep/search tool), or read a small line range."
          );
        }
        if (Number.isFinite(args.limit) && args.limit > 0 && args.limit < READ_MIN_LINES) {
          await record({ kind: "read-widened", session: input.sessionID, fromLines: args.limit, toLines: READ_MIN_LINES });
          args.limit = READ_MIN_LINES;
        }
        const abs = isAbsolute(filePath) ? filePath : resolve(root, filePath);
        let mtimeMs = null;
        try {
          // Identity = mtime + size + content hash: an edit that keeps the timestamp and size (tools
          // restoring mtimes) must never be answered with "unchanged".
          const st = await stat(abs);
          if (st.size > 4 * 1024 * 1024) return; // No safe identity without hashing: do not dedupe.
          const hash = createHash("sha1").update(await readFile(abs)).digest("hex");
          mtimeMs = `${st.mtimeMs}:${st.size}:${hash}`;
        } catch {
          return;
        }
        const { start, end } = readRange(args);
        const key = `${abs}|${start}|${end}`;
        const earlier = readRangeCovered(state.reads.get(abs) || [], { start, end, mtimeMs }, {
          calls: state.calls, now: Date.now(), withinCalls: DEDUPE_WITHIN_CALLS, withinMs: DEDUPE_WITHIN_MS
        });
        const asked = state.noted === key; // same range right after a note: always give the full text
        state.noted = null;
        pendingReads.set(input.callID ?? key, { abs, start, end, mtimeMs, key, state, duplicate: earlier && !asked });
        return;
      }
      if (input?.tool !== "bash") return;
      const command = output?.args?.command;
      // Local checks (npx tsc/eslint/vitest) look for node_modules/.bin in the directory the command
      // really runs in: the tool's `workdir`/`cwd` argument, else the session directory.
      const cwd = output?.args?.workdir || output?.args?.cwd || root;
      const blockBuild = existsSync(join(kiloDir, "block-build"));
      // Lift installation rules before checking every segment, not after the first denial.
      const blockInstall = !existsSync(join(kiloDir, "allow-install"));
      const why = blockedReason(command, { cwd, blockInstall, blockBuild });
      if (!why) return;
      await record({ kind: "blocked", why, session: input.sessionID });
      throw new PolicyError(
        `Blocked by ai-coding-token-optimizer (${why}). Dependencies are already installed and this command is slow and noisy. ` +
          "Use a narrow check instead (for example `npx tsc --noEmit` or `npx eslint <changed files>`). " +
          "If the task truly needs it, stop and ask the user to run it."
      );
    }),
    "tool.execute.after": failOpen(async (input, output) => {
      if (input?.tool === "read") {
        const args = input?.args;
        const fallbackKey = args ? `${resolve(root, String(args.filePath ?? args.path ?? ""))}|${readRange(args).start}|${readRange(args).end}` : null;
        const id = input.callID ?? fallbackKey;
        const pending = pendingReads.get(id);
        pendingReads.delete(id);
        if (!pending || typeof output?.output !== "string") return;
        const state = pending.state;
        if (sessions.get(input?.sessionID || "default") !== state) return;
        const { end } = deliveredReadRange(output.output, pending, output.metadata);
        if (end === null) return;
        // Only worth it when the text is clearly longer than the note (small files are just sent).
        if (pending.duplicate && end === pending.end && output.output.length > MIN_DEDUPE_CHARS) {
          const original = output.output.length;
          output.output =
            `[ai-coding-token-optimizer] Lines ${pending.start}-${pending.end - 1} of this file are unchanged since you read them a few steps ago; ` +
            "that text is already in your context above, so it was not sent again. " +
            "If you no longer have it (for example after a summary), read the same range again and the full text will be returned.";
          state.noted = pending.key;
          await record({ kind: "read-deduped", session: input.sessionID, beforeChars: original, afterChars: output.output.length });
          return;
        }
        // Paged ranges are backed by delivered lines relative to the requested offset.
        const list = state.reads.get(pending.abs) || [];
        list.push({ start: pending.start, end, mtimeMs: pending.mtimeMs, call: state.calls, at: Date.now() });
        state.reads.set(pending.abs, list.slice(-8));
        return;
      }
      if (input?.tool !== "bash" || typeof output?.output !== "string") return;
      if (existsSync(join(kiloDir, "no-compact"))) return;
      const before = output.output;
      const after = compact(before, input.args?.command);
      if (after.length >= before.length) return;
      output.output = after;
      await record({ kind: "compacted", session: input.sessionID, beforeChars: before.length, afterChars: after.length });
    })
  };
}, {});

// Kilo/OpenCode call every export of this file as a plugin, so this is the only export.
// Helpers are attached for tests.
AiCodingTokenOptimizer.blockedReason = blockedReason;
AiCodingTokenOptimizer.compact = compact;
