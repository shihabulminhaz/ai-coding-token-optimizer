// ai-coding-token-optimizer — Kilo Code / OpenCode plugin (managed file; `uninstall` removes it).
// Loaded automatically from .kilo/plugin/ at agent start. Restart/reload the agent after changes.
//
// What it does, only for the shell (bash) tool:
//   1. Blocks package installs, full builds and dev servers. These were the largest measured waste:
//      they add many turns and huge output, and every later turn re-sends that context.
//   2. Compacts long command output: strips ANSI codes, collapses repeated lines, keeps the head,
//      the tail and error-looking lines from the middle.
// It never reads or changes source files and never touches the read/edit/search tools.
//
// Allow a blocked command for one task: create the empty file .kilo/allow-install (delete it after).
// Turn compaction off: create .kilo/no-compact. Disable everything: delete this file.
// Activity (numbers only, no output text) is appended to .kilo/token-optimizer-log.jsonl.
import { appendFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

const BLOCK_RULES = [
  { re: /\b(npm|pnpm|yarn|bun|cnpm)(\.cmd|\.exe)?\s+(install|i|ci|add|update|upgrade)\b/i, why: "package install" },
  { re: /\bnpx\s+--yes\s+npm\b|\bcorepack\s+install\b/i, why: "package install" },
  { re: /\b(npm|pnpm|yarn|bun)(\.cmd|\.exe)?\s+(run\s+)?build\b/i, why: "full build" },
  { re: /\b(npx(\.cmd)?\s+)?(next|vite|nuxt|astro|remix|ng|turbo)\s+build\b/i, why: "full build" },
  { re: /\b(npm|pnpm|yarn|bun)(\.cmd|\.exe)?\s+(run\s+)?(dev|start|serve|preview)\b/i, why: "dev server (never exits)" },
  { re: /\b(npx\s+)?(next|vite|nuxt|astro)\s+(dev|start|preview)\b/i, why: "dev server (never exits)" }
];
const MAX_LINES = 80;
const HEAD = 25;
const TAIL = 40;
const MAX_MIDDLE_HITS = 30;
const SIGNAL = /\b(error|err!|fail(ed|ure)?|exception|cannot|could not|not found|undefined|warning|panic|traceback|assert)\b|✖|✗|×|\bTS\d{4}\b|:\d+:\d+/i;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function blockedReason(command) {
  if (typeof command !== "string") return null;
  for (const rule of BLOCK_RULES) if (rule.re.test(command)) return rule.why;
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

export const AiCodingTokenOptimizer = async ({ directory } = {}) => {
  const root = directory || process.cwd();
  const kiloDir = join(root, ".kilo");
  const record = async (entry) => {
    try {
      await mkdir(kiloDir, { recursive: true });
      await appendFile(join(kiloDir, "token-optimizer-log.jsonl"), JSON.stringify({ t: Date.now(), ...entry }) + "\n", "utf8");
    } catch {}
  };
  return {
    "tool.execute.before": async (input, output) => {
      if (input?.tool !== "bash") return;
      const command = output?.args?.command;
      const why = blockedReason(command);
      if (!why || existsSync(join(kiloDir, "allow-install"))) return;
      await record({ kind: "blocked", why, session: input.sessionID });
      throw new Error(
        `Blocked by ai-coding-token-optimizer (${why}). Dependencies are already installed and this command is slow and noisy. ` +
          "Use a narrow check instead (for example `npx tsc --noEmit` or `npx eslint <changed files>`). " +
          "If the task truly needs it, stop and ask the user to run it, or to create the file .kilo/allow-install."
      );
    },
    "tool.execute.after": async (input, output) => {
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
