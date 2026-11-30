// ai-coding-token-optimizer — block-aware diagnostic extraction for long command output.
// Finds whole error blocks (not single lines) in tsc, ESLint, node test (TAP/spec), Vitest, Jest,
// Next build, Python and PowerShell output, keeps each block complete (path, message, test name,
// expected/actual, cause chain, first project frame), collapses identical blocks, and adds a short
// "where to read next" hint. Unknown formats are left to the caller's normal compaction.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const SIGNAL = /\b(error|err!|fail(ed|ure)?|exception|cannot|could not|not found|panic|traceback|assert(ion)?)\b|✖|✗|×|\bTS\d{4}\b/i;
const MAX_BLOCK_LINES = 60;

function startType(lines, i) {
  const s = lines[i];
  if (/^\S.*\(\d+,\d+\): (?:error|warning) TS\d+:/.test(s)) return "tsc";
  if (/^\S.*:\d+:\d+ - (?:error|warning) TS\d+:/.test(s)) return "tsc"; // tsc --pretty
  if (/\.[cm]?[jt]sx?$/.test(s.trim()) && /^\s+\d+:\d+\s+(?:error|warning)\b/.test(lines[i + 1] || "")) return "eslint";
  if (/^\s*# Subtest:/.test(s) && /^\s*not ok \d+ - /.test(lines[i + 1] || "")) return "tap";
  if (/^\s*not ok \d+ - /.test(s) && !/^\s*# Subtest:/.test(lines[i - 1] || "")) return "tap";
  if (/^\s*✖ .+\(\d+(\.\d+)?m?s\)\s*$/.test(s) && /^\s{2,}\S/.test(lines[i + 1] || "")) return "spec"; // node --test spec reporter
  if (/^\s*FAIL\s+\S/.test(s)) return s.includes(" > ") ? "vitest" : "jest";
  if (/^\s*●\s+\S/.test(s)) return "jest";
  if (/^Failed to compile\.?\s*$/.test(s)) return "next";
  if (/^Traceback \(most recent call last\):/.test(s)) return "python";
  if (/^[\w-]+ : /.test(s) && lines.slice(i + 1, i + 9).some((l) => /^At .+:\d+ char:\d+/.test(l))) return "powershell";
  return null;
}

/** Returns unique diagnostic blocks: { type, start, end, body, repeats }. */
export function extractDiagnostics(lines) {
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const type = startType(lines, i);
    if (!type) continue;
    let j = i + 1;
    while (j < lines.length && j - i < MAX_BLOCK_LINES) {
      const l = lines[j];
      if (type === "tap" && /^\s+\.\.\.\s*$/.test(l)) {
        j++;
        break;
      }
      if (!l.trim()) {
        if (type === "tap" || type === "spec") {
          j++;
          continue;
        }
        const next = lines.slice(j + 1).find((x) => x.trim()) || "";
        if (type === "python" && /^(During handling|The above exception|Traceback)/.test(next)) {
          j++;
          continue;
        }
        break;
      }
      if (type === "tsc" && !/^\s+/.test(l)) break;
      if (type === "spec" && !/^\s{2,}/.test(l)) break;
      if (type !== "python" && startType(lines, j)) break;
      j++;
    }
    while (j > i + 1 && !lines[j - 1].trim()) j--;
    records.push({ type, start: i, end: j, body: lines.slice(i, j).join("\n") });
    i = j - 1;
  }
  const unique = new Map();
  for (const r of records) {
    // Same failure printed twice (inline and in a summary) differs only in indentation and timings.
    const norm = r.body
      .split("\n")
      .map((l) => l.trim().replace(/\(\d+(\.\d+)?m?s\)/g, ""))
      .join("\n");
    const key = createHash("sha1").update(norm).digest("hex");
    if (unique.has(key)) unique.get(key).repeats++;
    else unique.set(key, { ...r, repeats: 1 });
  }
  return [...unique.values()];
}

const NOT_PROJECT = /node_modules|node:|internal\/|site-packages|[\\/]lib[\\/]python/;

/** Best source location for a block: "path:line[:col]", or null when the output names none. */
export function locationOf(r) {
  const b = r.body;
  let m;
  if (r.type === "tsc" && (m = b.match(/^(.+?)\((\d+),(\d+)\)/) || b.match(/^(.+?):(\d+):(\d+) - /))) return { file: m[1], line: +m[2] };
  if (r.type === "eslint" && (m = b.match(/^(.+)\n\s+(\d+):(\d+)/))) return { file: m[1].trim(), line: +m[2] };
  if (r.type === "powershell" && (m = b.match(/^At (.+):(\d+) char:\d+/m))) return { file: m[1], line: +m[2] };
  if (r.type === "python") {
    const frames = [...b.matchAll(/File "([^"]+)", line (\d+)/g)].filter((x) => !NOT_PROJECT.test(x[1]));
    if (frames.length) return { file: frames[0][1], line: +frames[0][2] };
  }
  if (r.type === "next" && (m = b.match(/^(\.\/\S+\.[cm]?[jt]sx?)(?::(\d+))?/m))) return { file: m[1], line: m[2] ? +m[2] : null };
  const frames = [...b.matchAll(/(?:\(|❯\s+|at\s+|location: ')((?:[A-Za-z]:)?[^\s'()]+\.[cm]?[jt]sx?):(\d+):(\d+)/g)].filter((x) => !NOT_PROJECT.test(x[1]));
  // The deepest project frame inside a test file is usually the failing assertion; prefer stack over location.
  const pick = frames.find((x) => /\.(test|spec)\./.test(x[1]) && !/location: '/.test(x[0])) || frames[0];
  return pick ? { file: pick[1], line: +pick[2] } : null;
}

const cleanPath = (p) => {
  if (!/^file:\/\//i.test(p)) return p;
  try {
    return fileURLToPath(p);
  } catch {
    return p;
  }
};

// One "where to read" line for all blocks: grouped per file with a line range, so the agent reads
// each file once around the errors instead of scanning it.
function hints(blocks) {
  const files = new Map();
  const noLine = new Set();
  for (const r of blocks) {
    const at = locationOf(r);
    if (!at) continue;
    const file = cleanPath(at.file);
    if (!at.line) {
      noLine.add(file);
      continue;
    }
    const g = files.get(file) || { min: at.line, max: at.line };
    g.min = Math.min(g.min, at.line);
    g.max = Math.max(g.max, at.line);
    files.set(file, g);
  }
  const out = [...files].slice(0, 8).map(([f, g]) => {
    const from = Math.max(1, g.min - 15);
    const limit = Math.min(200, g.max - from + 25);
    return `${f} line${g.min === g.max ? ` ${g.min}` : `s ${g.min}-${g.max}`} (read offset ${from}, limit ${limit})`;
  });
  for (const f of [...noLine].slice(0, 4)) out.push(`${f} (no line given: search it for the name in the message)`);
  return out.length ? `[next: read only these ranges: ${out.join("; ")}]` : "";
}

// Stack frames from node internals / dependencies say nothing about the bug; keep a count instead.
function trimFrames(body) {
  const lines = body.split("\n");
  const out = [];
  let hidden = 0;
  for (const l of lines) {
    if (/^\s+at\s/.test(l) && NOT_PROJECT.test(l)) {
      hidden++;
      continue;
    }
    if (hidden) out.push(`    [${hidden} internal stack frame(s) hidden]`);
    hidden = 0;
    out.push(l);
  }
  if (hidden) out.push(`    [${hidden} internal stack frame(s) hidden]`);
  return out.join("\n");
}

/**
 * Renders long output as: first lines + every diagnostic block (complete) + hints + last lines.
 * Returns null when no known diagnostic block is found, so the caller can fall back.
 */
export function renderDiagnostics(lines, { maxChars = 24000, headLines = 5, tailLines = 15 } = {}) {
  const blocks = extractDiagnostics(lines);
  if (!blocks.length) return null;
  const covered = new Set();
  for (const r of blocks) for (let k = r.start; k < r.end; k++) covered.add(k);
  // Error-looking lines outside any block (e.g. a summary) are kept too, so nothing is lost silently.
  const loose = [];
  for (let i = headLines; i < lines.length - tailLines; i++) {
    if (!covered.has(i) && SIGNAL.test(lines[i])) loose.push(lines[i].length > 300 ? lines[i].slice(0, 300) + " ..." : lines[i]);
  }
  const repeats = blocks.reduce((n, r) => n + r.repeats - 1, 0);
  const head = lines.slice(0, headLines);
  // Final lines carry the exit summary; skip the ones that only repeat a block already shown.
  const tail = lines.slice(-tailLines).filter((_, k) => !covered.has(lines.length - tailLines + k));
  const budget = Math.max(2000, maxChars - head.join("\n").length - tail.join("\n").length - 600);
  const parts = [];
  let used = 0;
  let dropped = 0;
  for (const r of blocks) {
    const part = `${trimFrames(r.body)}${r.repeats > 1 ? `\n[same block x${r.repeats}]` : ""}`;
    if (used + part.length > budget) {
      dropped++;
      continue;
    }
    parts.push(part);
    used += part.length + 2;
  }
  const looseKept = loose.slice(0, 20);
  const shownLines = head.length + tail.length + parts.reduce((n, p) => n + p.split("\n").length, 0);
  const note =
    `[... ${Math.max(0, lines.length - shownLines)} of ${lines.length} lines omitted by ai-coding-token-optimizer; kept ${parts.length} complete error block(s)` +
    (repeats ? `, ${repeats} identical repeat(s) collapsed` : "") +
    (dropped ? `; ${dropped} more block(s) not shown: re-run the check on fewer files` : "") +
    ". Go to the file:line given; do not re-run the full command to read it again ...]";
  return [
    ...head,
    note,
    parts.join("\n\n"),
    hints(blocks),
    ...(looseKept.length ? ["[... other error lines ...]", ...looseKept] : []),
    "[... end of output ...]",
    ...tail
  ].join("\n");
}
