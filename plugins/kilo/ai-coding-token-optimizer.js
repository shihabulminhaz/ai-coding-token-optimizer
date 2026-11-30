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
// Allow a blocked command for one task: create the empty file .kilo/allow-install (delete it after).
// Opt into blocking build commands: create .kilo/block-build.
// Turn compaction off: create .kilo/no-compact. Turn the read guard off: create .kilo/no-read-guard.
// Disable everything: delete this file.
// Activity (numbers only, no output text) is appended to .kilo/token-optimizer-log.jsonl.
import { appendFile, mkdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const BLOCK_RULES = [
  { re: /\b(npm|pnpm|yarn|bun|cnpm)(\.cmd|\.exe)?\s+(install|i|ci|add|update|upgrade)\b/i, why: "package install" },
  { re: /\bnpx\s+--yes\s+npm\b|\bcorepack\s+install\b/i, why: "package install" },
  { re: /\b(npm|pnpm|yarn|bun)(\.cmd|\.exe)?\s+(run\s+)?(dev|start|serve|preview)\b/i, why: "dev server (never exits)" },
  { re: /\b(npx\s+)?(next|vite|nuxt|astro)\s+(dev|start|preview)\b/i, why: "dev server (never exits)" }
];
const BUILD_BLOCK_RULES = [
  { re: /\b(npm|pnpm|yarn|bun)(\.cmd|\.exe)?\s+(run\s+)?build\b/i, why: "full build" },
  { re: /\b(npx(\.cmd)?\s+)?(next|vite|nuxt|astro|remix|ng|turbo)\s+build\b/i, why: "full build" }
];
const MAX_LINES = 80;
const HEAD = 25;
const TAIL = 40;
const MAX_MIDDLE_HITS = 30;
const SIGNAL = /\b(error|err!|fail(ed|ure)?|exception|cannot|could not|not found|undefined|warning|panic|traceback|assert)\b|✖|✗|×|\bTS\d{4}\b|:\d+:\d+/i;
const READ_MIN_LINES = 250;
const READ_DEFAULT_LINES = 2000; // OpenCode/Kilo read tool default when no limit is given
const DEDUPE_WITHIN_CALLS = 12; // tool calls; covers a read->grep->edit->test cycle before context pruning
const DEDUPE_WITHIN_MS = 10 * 60 * 1000;
const MIN_DEDUPE_CHARS = 1500;
const LOCK_FILE = /(^|[\\/])(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|uv\.lock)$/i;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function blockedReason(command, { blockBuild = false } = {}) {
  if (typeof command !== "string") return null;
  for (const rule of BLOCK_RULES) if (rule.re.test(command)) return rule.why;
  if (blockBuild) {
    for (const rule of BUILD_BLOCK_RULES) if (rule.re.test(command)) return rule.why;
  }
  return null;
}

function compact(text) {
  if (typeof text !== "string") return text;
  const clean = text.replace(ANSI, "").replace(/\r\n?/g, "\n");
  const raw = clean.split("\n");
  // Collapse runs of identical lines (progress bars, repeated warnings).
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    let j = i;
    while (j + 1 < raw.length && raw[j + 1] === raw[i]) j++;
    lines.push(j > i ? `${raw[i]}  [x${j - i + 1}]` : raw[i]);
    i = j;
  }
  if (lines.length <= MAX_LINES) return lines.join("\n");
  const head = lines.slice(0, HEAD);
  const tail = lines.slice(-TAIL);
  const middle = lines.slice(HEAD, lines.length - TAIL);
  const hits = middle.filter((l) => SIGNAL.test(l));
  const kept = hits.slice(0, MAX_MIDDLE_HITS);
  const omitted = middle.length - kept.length;
  const note = `[... ${omitted} of ${lines.length} lines omitted by ai-coding-token-optimizer${hits.length > kept.length ? `; ${hits.length - kept.length} more error/warning lines not shown` : ""}. Re-run a narrower command (one file, a filter, or a line range) if you need them ...]`;
  return [...head, ...(kept.length ? ["[... error/warning lines from the omitted middle ...]", ...kept] : []), note, ...tail].join("\n");
}

function readRange(args) {
  const start = Number.isFinite(args?.offset) ? Math.max(0, args.offset) : 0;
  const limit = Number.isFinite(args?.limit) && args.limit > 0 ? args.limit : READ_DEFAULT_LINES;
  return { start, end: start + limit };
}

export const AiCodingTokenOptimizer = async ({ directory } = {}) => {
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
    event: async ({ event } = {}) => {
      // After a summary/compaction the earlier reads are no longer in context: forget them.
      if (typeof event?.type === "string" && event.type.includes("compact")) {
        const id = event.properties?.sessionID;
        if (id) sessions.delete(id);
        else sessions.clear();
      }
    },
    "tool.execute.before": async (input, output) => {
      const state = sessionState(input?.sessionID);
      state.calls++;
      if (input?.tool === "read") {
        const args = output?.args;
        const filePath = args?.filePath ?? args?.path;
        if (!args || typeof filePath !== "string" || existsSync(join(kiloDir, "no-read-guard"))) return;
        if (LOCK_FILE.test(filePath) && !Number.isFinite(args.limit)) {
          await record({ kind: "lockfile-read-blocked", session: input.sessionID });
          throw new Error(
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
          mtimeMs = (await stat(abs)).mtimeMs;
        } catch {
          return;
        }
        const { start, end } = readRange(args);
        const key = `${abs}|${start}|${end}`;
        const now = Date.now();
        const earlier = (state.reads.get(abs) || []).find(
          (r) => r.mtimeMs === mtimeMs && r.start <= start && r.end >= end && state.calls - r.call <= DEDUPE_WITHIN_CALLS && now - r.at <= DEDUPE_WITHIN_MS
        );
        const asked = state.noted === key; // same range right after a note: always give the full text
        state.noted = null;
        pendingReads.set(input.callID ?? key, { abs, start, end, mtimeMs, key, duplicate: Boolean(earlier) && !asked });
        return;
      }
      if (input?.tool !== "bash") return;
      const command = output?.args?.command;
      const why = blockedReason(command, { blockBuild: existsSync(join(kiloDir, "block-build")) });
      if (!why || existsSync(join(kiloDir, "allow-install"))) return;
      await record({ kind: "blocked", why, session: input.sessionID });
      throw new Error(
        `Blocked by ai-coding-token-optimizer (${why}). Dependencies are already installed and this command is slow and noisy. ` +
          "Use a narrow check instead (for example `npx tsc --noEmit` or `npx eslint <changed files>`). " +
          "If the task truly needs it, stop and ask the user to run it, or to create the file .kilo/allow-install."
      );
    },
    "tool.execute.after": async (input, output) => {
      if (input?.tool === "read") {
        const state = sessionState(input?.sessionID);
        const args = input?.args;
        const fallbackKey = args ? `${resolve(root, String(args.filePath ?? args.path ?? ""))}|${readRange(args).start}|${readRange(args).end}` : null;
        const id = input.callID ?? fallbackKey;
        const pending = pendingReads.get(id);
        pendingReads.delete(id);
        if (!pending || typeof output?.output !== "string") return;
        // Only worth it when the text is clearly longer than the note (small files are just sent).
        if (pending.duplicate && output.output.length > MIN_DEDUPE_CHARS) {
          const original = output.output.length;
          output.output =
            `[ai-coding-token-optimizer] Lines ${pending.start + 1}-${pending.end} of this file are unchanged since you read them a few steps ago; ` +
            "that text is already in your context above, so it was not sent again. " +
            "If you no longer have it (for example after a summary), read the same range again and the full text will be returned.";
          state.noted = pending.key;
          await record({ kind: "read-deduped", session: input.sessionID, beforeChars: original, afterChars: output.output.length });
          return;
        }
        const list = state.reads.get(pending.abs) || [];
        list.push({ start: pending.start, end: pending.end, mtimeMs: pending.mtimeMs, call: state.calls, at: Date.now() });
        state.reads.set(pending.abs, list.slice(-8));
        return;
      }
      if (input?.tool !== "bash" || typeof output?.output !== "string") return;
      if (existsSync(join(kiloDir, "no-compact"))) return;
      const before = output.output;
      const after = compact(before);
      if (after.length >= before.length) return;
      output.output = after;
      await record({ kind: "compacted", session: input.sessionID, beforeChars: before.length, afterChars: after.length });
    }
  };
};

// Kilo/OpenCode call every export of this file as a plugin, so this is the only export.
// Helpers are attached for tests.
AiCodingTokenOptimizer.blockedReason = blockedReason;
AiCodingTokenOptimizer.compact = compact;
