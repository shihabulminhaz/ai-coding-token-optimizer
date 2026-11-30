// ai-coding-token-optimizer — pure helpers for the OpenCode 2.x plugin (no OpenCode imports, so
// they run under plain Node for tests).
import { existsSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { renderDiagnostics } from "./diagnostics.js";
import { dirname, join, resolve } from "node:path";

// Commands that install or download packages. Matched per command segment (split on ; && || |).
const INSTALL_RULES = [
  { re: /\b(npm|pnpm|yarn|bun|cnpm)(\.cmd|\.exe)?\s+(install|i|ci|add|update|upgrade|up)\b/i, why: "package install" },
  { re: /\b(pnpm|yarn)(\.cmd)?\s+dlx\b|\bbunx\b|\bcorepack\s+(install|enable|prepare)\b/i, why: "package download" },
  { re: /\b(pip|pip3|pipx)(\.exe)?\s+install\b|\b(python3?|py)(\.exe)?\s+-m\s+pip\s+install\b|\buv\s+(pip\s+install|add|sync|tool\s+install)\b/i, why: "package install" },
  { re: /\b(poetry\s+(add|install)|conda\s+install|mamba\s+install|gem\s+install|composer\s+(install|require|update)|cargo\s+(install|add)|go\s+(install|get)\b|dotnet\s+(add\s+\S+\s+package|tool\s+install))/i, why: "package install" },
  { re: /\b(winget|choco|scoop|brew|apt|apt-get|dnf|yum|pacman)(\.exe)?\s+(install|upgrade|add|-S)\b|\b(Install-Module|Install-Package|Install-Script|Update-Module)\b/i, why: "system package install" }
];
const DEV_RULES = [
  { re: /\b(npm|pnpm|yarn|bun)(\.cmd|\.exe)?\s+(run\s+)?(dev|start|serve|preview|watch)\b/i, why: "dev server (never exits)" },
  { re: /\b(next|vite|nuxt|astro|remix)\s+(dev|start|preview)\b/i, why: "dev server (never exits)" }
];
const BUILD_RULES = [
  { re: /\b(npm|pnpm|yarn|bun)(\.cmd|\.exe)?\s+(run\s+)?build\b/i, why: "full build" },
  { re: /\b(next|vite|nuxt|astro|remix|ng|turbo)\s+build\b/i, why: "full build" }
];
// Segments that only print or record text (a commit message may mention "npm install").
const TEXT_ONLY = /^\s*(git|gh|echo|printf|Write-Host|Write-Output|Write-Verbose|#|rem\b)/i;
const NPX = /(?:^|[\s;&|(])(npx|npm\s+exec|npm\s+x)(?:\.cmd|\.exe)?\s+([^;&|]*)/gi;

export const DEFAULTS = Object.freeze({
  maxLines: 80, // shell output longer than this is compacted
  head: 25,
  tail: 40,
  middleHits: 30, // error-looking lines kept from the omitted middle
  otherMaxLines: 300, // other tools (grep, glob, list, MCP, web) get a looser limit
  maxChars: 24000, // any tool text longer than this is cut even when it has few lines
  readMinLines: 250,
  readMaxLines: 0, // > 0: a read without a limit gets this limit (the read tool says where to continue)
  dedupeWithinCalls: 12,
  dedupeWithinMs: 10 * 60 * 1000,
  minDedupeChars: 1500,
  blockInstall: true,
  blockDevServer: true,
  blockBuild: false,
  readGuard: true,
  fixPowerShell: true,
  diagnostics: true, // keep whole error blocks + file:line hints when compacting long output
  dedupeRepeatedFailures: false, // "same failure as before, nothing changed" for identical failing reruns
  linkNodeModules: false, // borrow the main checkout's node_modules (junction) in a worktree with the same lockfile
  compact: true
});

export function settings(options = {}) {
  const out = { ...DEFAULTS };
  for (const [k, v] of Object.entries(options || {})) {
    if (!(k in DEFAULTS)) continue;
    if (typeof DEFAULTS[k] === "number" && Number.isFinite(Number(v)) && Number(v) > 0) out[k] = Number(v);
    if (typeof DEFAULTS[k] === "boolean" && typeof v === "boolean") out[k] = v;
  }
  return out;
}

// options.dropTools: tool ids or `*` globs ("browser_*") removed from what the model is offered.
// Every offered tool's schema is re-sent on every step, so unused tools cost tokens all the time.
export function toolMatcher(patterns) {
  const list = (Array.isArray(patterns) ? patterns : []).filter((p) => typeof p === "string" && p.trim());
  if (!list.length) return null;
  const res = list.map((p) => new RegExp("^" + p.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i"));
  return (id) => res.some((re) => re.test(id));
}

// Agents often pipe into Unix filters; on PowerShell those fail and cost a turn. Rewrites only the
// piped forms (`... | tail -n 20`, `| head -5`, `| grep -i foo`, `| wc -l`) to PowerShell equivalents.
export function psFix(command) {
  if (typeof command !== "string") return command;
  if (/\b(bash|sh|zsh|wsl)(\.exe)?\s+(-\w*c|--)\s/i.test(command)) return command; // a real Unix shell runs it
  const { masked, restore } = maskQuotes(command); // text inside quotes/here-strings is data: never rewritten
  const fixed = masked
    .replace(/\|\s*tail\s+(?:-n\s*)?-?(\d+)\b/g, "| Select-Object -Last $1")
    .replace(/\|\s*tail\b(?!\s*-)/g, "| Select-Object -Last 10")
    .replace(/\|\s*head\s+(?:-n\s*)?-?(\d+)\b/g, "| Select-Object -First $1")
    .replace(/\|\s*head\b(?!\s*-)/g, "| Select-Object -First 10")
    .replace(/\|\s*wc\s+-l\b/g, "| Measure-Object -Line | Select-Object -ExpandProperty Lines")
    .replace(/\|\s*grep\s+((?:-[EiFv]+\s+)*)("[^"]*"|'[^']*'|[^\s|;]+)/g, (_, flags, pat) => {
      const f = flags.replace(/\s+/g, "");
      return `| Select-String -Pattern ${pat}${/i/.test(f) ? "" : " -CaseSensitive"}${/F/.test(f) ? " -SimpleMatch" : ""}${/v/.test(f) ? " -NotMatch" : ""}`;
    });
  return fixed === masked ? command : restore(fixed);
}

export function segments(command) {
  return String(command).split(/;|&&|\|\||\||\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function hasLocalBin(name, cwd) {
  if (!cwd) return false;
  let dir = resolve(cwd);
  for (;;) {
    const bin = join(dir, "node_modules", ".bin", name);
    if (existsSync(bin) || existsSync(bin + ".cmd") || existsSync(bin + ".ps1")) return true;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

// npx/npm exec runs a local bin when the project has it, and downloads the package otherwise.
export function npxDownloads(segment, cwd) {
  for (const m of segment.matchAll(NPX)) {
    const words = m[2].trim().split(/\s+/).filter(Boolean);
    let name = null;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (/^(--yes|-y|-p|--package(=.*)?)$/.test(w)) return true; // explicit download
      if (/^(--no-install|--no|--offline)$/.test(w)) return false;
      if (w.startsWith("-")) continue;
      name = w;
      break;
    }
    if (!name) continue;
    if (/^@?[^@\s]+@/.test(name)) return true; // pkg@version is always fetched
    const bin = name.startsWith("@") ? name.split("/")[1] || name : name;
    if (!hasLocalBin(bin, cwd)) return true;
  }
  return false;
}

// Replace quoted text and here-strings with placeholders so text the command only prints, searches
// for or passes to another program (`Select-String -Pattern "npm ci"`, `node -e "..."`) is not
// treated as a command. `unmask` restores a placeholder (used for `cd "path"`).
export function maskQuotes(command) {
  const saved = [];
  const keep = (m) => `"__Q${saved.push(m) - 1}__"`;
  const masked = String(command)
    .replace(/@'[\s\S]*?'@|@"[\s\S]*?"@/g, keep)
    // A double-quoted string with $( ... ) runs that command in PowerShell, so it stays visible.
    .replace(/"(?:[^"`\\]|[`\\].)*"|'[^']*'/g, (m) => (m.startsWith('"') && m.includes("$(") ? m : keep(m)));
  const unmask = (t) => t.replace(/"__Q(\d+)__"/g, (_, i) => saved[Number(i)]).replace(/^["']|["']$/g, "");
  const restore = (t) => t.replace(/"__Q(\d+)__"/g, (_, i) => saved[Number(i)]);
  return { masked, unmask, restore };
}

// Commands that run inside another command: `bash -c "..."`, `powershell -Command "..."`, `$( ... )`.
const NESTED_SHELL = /\b(?:bash|sh|zsh|wsl|powershell|pwsh|cmd)(?:\.exe)?\b[^|;&]*?\s(?:-c|-Command|\/c|--)\s+(?:"((?:[^"`\\]|[`\\].)*)"|'([^']*)')/gi;
export function nestedCommands(command) {
  const out = [];
  for (const m of String(command).matchAll(NESTED_SHELL)) out.push(m[1] ?? m[2]);
  for (const m of String(command).matchAll(/\$\(([^()]*)\)/g)) out.push(m[1]);
  return out.filter((c) => c && c !== command);
}

// `npm --prefix web install`, `pnpm -C web add x`, `npm "install"`: skip flags, read the subcommand.
const PM = /^(npm|pnpm|yarn|bun|cnpm)(\.cmd|\.exe)?$/i;
const PM_ARG_FLAGS = /^(--prefix|-C|--cwd|--dir|--filter|-F|-w|--workspace)$/;
const PM_INSTALL = /^(install|i|ci|add|update|upgrade|up)$/i;
function pmInstalls(seg, unmask = (t) => t) {
  const words = seg.replace(/^&\s*/, "").split(/\s+/).filter(Boolean);
  if (!PM.test(words[0] || "")) return false;
  for (let i = 1; i < words.length; i++) {
    const w = unmask(words[i]);
    if (PM_ARG_FLAGS.test(w)) {
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    return PM_INSTALL.test(w);
  }
  return false;
}

const CD = /^(?:cd|chdir|pushd|Set-Location|sl)(?:\s+-Path)?\s+(\S.*?)\s*$/i;

// Visits each command segment with the directory it runs in (following `cd sub`, `Set-Location sub`,
// `pushd sub`), so `cd web && npx next lint` finds web/node_modules.
function walk(command, cwd, visit) {
  const { masked, unmask } = maskQuotes(command);
  let dir = cwd;
  for (const seg of segments(masked)) {
    const cd = seg.match(CD);
    if (cd) {
      if (dir) dir = resolve(dir, unmask(cd[1]));
      continue;
    }
    const r = visit?.(seg, dir, unmask);
    if (r) return r;
  }
  return { dir };
}

// The directory a command finally runs in (after its `cd` segments).
export function commandDir(command, cwd) {
  return walk(command, cwd, null).dir;
}

export function blockedReason(command, { cwd, blockInstall = true, blockDevServer = true, blockBuild = false } = {}) {
  if (typeof command !== "string" || !command.trim()) return null;
  const opts = { cwd, blockInstall, blockDevServer, blockBuild };
  for (const inner of nestedCommands(command)) {
    const why = blockedReason(inner, opts);
    if (why) return why;
  }
  const found = walk(command, cwd, (seg, dir, unmask) => {
    if (TEXT_ONLY.test(seg)) return null;
    if (blockInstall) {
      if (pmInstalls(seg, unmask)) return { why: "package install" };
      for (const r of INSTALL_RULES) if (r.re.test(seg)) return { why: r.why };
      if (npxDownloads(seg, dir)) return { why: "package download (npx package not installed locally)" };
    }
    if (blockDevServer) for (const r of DEV_RULES) if (r.re.test(seg)) return { why: r.why };
    if (blockBuild) for (const r of BUILD_RULES) if (r.re.test(seg)) return { why: r.why };
    return null;
  });
  return found.why ?? null;
}

// Fingerprint of the working tree for "nothing changed since the last failing run": HEAD + the
// content hash of every changed/untracked file git reports. null when git is unavailable (then the
// caller must not dedupe).
export function workspaceFingerprint(dir) {
  if (!dir) return null;
  try {
    const git = (args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    const head = git(["rev-parse", "HEAD"]).trim();
    const top = git(["rev-parse", "--show-toplevel"]).trim();
    const status = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const h = createHash("sha1").update(head + "\0" + status);
    const files = status.split("\0").filter(Boolean).map((e) => e.slice(3)).slice(0, 300);
    for (const f of files) {
      try {
        const p = join(top, f);
        h.update(f + "\0" + (statSync(p).size <= 4 * 1024 * 1024 ? createHash("sha1").update(readFileSync(p)).digest("hex") : String(statSync(p).mtimeMs)));
      } catch {
        h.update(f + "\0gone");
      }
    }
    return h.digest("hex");
  } catch {
    return null;
  }
}

// Output identity for repeated failures: ignore timings so "same failure" is recognised.
export function outputFingerprint(text) {
  return createHash("sha1")
    .update(String(text).replace(/\d+(\.\d+)?\s?m?s\b/g, "#").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "#"))
    .digest("hex");
}

const LOCKS = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

// A git worktree without node_modules can borrow the main checkout's node_modules through a
// directory junction (no extra disk), but only when its lockfile is byte-identical.
// Returns "present" | "linked" | "lock-differs" | "no-source" | "not-node".
export function ensureNodeModules(dir, { gitCommonDir } = {}) {
  if (!dir || !existsSync(join(dir, "package.json"))) return "not-node";
  if (existsSync(join(dir, "node_modules"))) return "present";
  let common;
  try {
    common = gitCommonDir ? gitCommonDir(dir) : execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return "no-source";
  }
  const main = dirname(resolve(common));
  if (!main || resolve(main) === resolve(dir) || !existsSync(join(main, "node_modules"))) return "no-source";
  const lock = LOCKS.find((f) => existsSync(join(dir, f)));
  if (!lock || !existsSync(join(main, lock))) return "lock-differs";
  if (!readFileSync(join(dir, lock)).equals(readFileSync(join(main, lock)))) return "lock-differs";
  try {
    symlinkSync(join(main, "node_modules"), join(dir, "node_modules"), "junction");
  } catch (e) {
    if (!existsSync(join(dir, "node_modules"))) return "no-source";
  }
  return "linked";
}

const SIGNAL = /\b(error|err!|fail(ed|ure)?|exception|cannot|could not|not found|undefined|warning|panic|traceback|assert)\b|✖|✗|×|\bTS\d{4}\b|:\d+:\d+/i;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

// Strip ANSI, collapse repeated lines, keep head + tail + error lines from the middle, and say how
// many lines were dropped. Returns the input unchanged when it is already short.
export function compact(text, opts = {}) {
  if (typeof text !== "string") return text;
  const o = { ...DEFAULTS, ...opts };
  const raw = text.replace(ANSI, "").replace(/\r\n?/g, "\n").split("\n");
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    let j = i;
    while (j + 1 < raw.length && raw[j + 1] === raw[i]) j++;
    lines.push(j > i ? `${raw[i]}  [x${j - i + 1}]` : raw[i]);
    i = j;
  }
  // Long output with recognisable error blocks (tsc, ESLint, tests, Next, Python, PowerShell): keep
  // each block whole plus a "read file:line" hint, instead of sampling single lines.
  if (o.diagnostics && (lines.length > o.maxLines || text.length > o.maxChars)) {
    const d = renderDiagnostics(lines, { maxChars: o.maxChars, headLines: Math.min(5, o.head), tailLines: Math.min(15, o.tail) });
    if (d && d.length < text.length) return d;
  }
  let out;
  if (lines.length > o.maxLines) {
    const head = lines.slice(0, o.head);
    const tail = lines.slice(-o.tail);
    const middle = lines.slice(o.head, lines.length - o.tail);
    const hits = middle.filter((l) => SIGNAL.test(l));
    const kept = hits.slice(0, o.middleHits);
    const note =
      `[... ${middle.length - kept.length} of ${raw.length} lines omitted by ai-coding-token-optimizer` +
      (hits.length > kept.length ? `; ${hits.length - kept.length} more error/warning lines not shown` : "") +
      ". Re-run a narrower command (one file, a filter, or a line range) if you need them ...]";
    out = [...head, ...(kept.length ? ["[... error/warning lines from the omitted middle ...]", ...kept] : []), note, ...tail].join("\n");
  } else {
    out = lines.join("\n");
  }
  if (out.length > o.maxChars) {
    const keepHead = Math.floor(o.maxChars * 0.4);
    const keepTail = Math.floor(o.maxChars * 0.5);
    // Keep error-looking lines from the cut part (each shortened), so a lone diagnostic is never lost.
    const middle = out.slice(keepHead, out.length - keepTail);
    const kept = [];
    let used = 0;
    for (const l of middle.split("\n")) {
      if (!SIGNAL.test(l) || kept.length >= o.middleHits) continue;
      const short = l.length > 300 ? l.slice(0, 300) + " ..." : l;
      if (used + short.length > 3000) break;
      kept.push(short);
      used += short.length + 1;
    }
    out =
      out.slice(0, keepHead) +
      `\n[... ${middle.length} characters omitted by ai-coding-token-optimizer (${raw.length} lines total). Narrow the command or the range ...]\n` +
      (kept.length ? "[... error/warning lines from the omitted part ...]\n" + kept.join("\n") + "\n" : "") +
      out.slice(-keepTail);
  }
  return out.length < text.length ? out : text;
}

export const LOCK_FILE = /(^|[\\/])(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|uv\.lock)$/i;
