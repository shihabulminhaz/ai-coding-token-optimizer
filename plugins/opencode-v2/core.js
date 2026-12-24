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
  { re: /\b(next|vite|nuxt|astro|remix)\s+(dev|start|preview)\b/i, why: "dev server (never exits)" }
];
const BUILD_RULES = [
  { re: /\b(next|vite|nuxt|astro|remix|ng|turbo)\s+build\b/i, why: "full build" }
];
const DEV_SCRIPTS = /^(dev|start|serve|preview|watch)(:[\w-]+)?$/i;
const BUILD_SCRIPT = /^build(:[\w-]+)?$/i;
// Segments that only print, record or search text (a commit message or a grep may mention "npm install").
const TEXT_ONLY = /^\s*(?:(?:git|gh|echo|printf|Write-Host|Write-Output|Write-Verbose|rem|grep|egrep|fgrep|rg|ag|findstr|Select-String|sls|cat|type|less|more|head|tail|man|which|where|whereis|Get-Content|gc|Get-Command)(?:\.exe|\.cmd)?(?:\s|$)|#)/i;

// Only deliberate policy denials may escape a hook; host/API failures must not break tool calls.
export class PolicyError extends Error {}
export function failOpen(fn, fallback) {
  const failed = (error) => {
    if (error instanceof PolicyError) throw error;
    return fallback;
  };
  return (...args) => {
    try {
      const result = fn(...args);
      return result && typeof result.then === "function" ? result.catch(failed) : result;
    } catch (error) {
      return failed(error);
    }
  };
}

export const DEFAULTS = Object.freeze({
  maxLines: 80, // shell output longer than this is compacted
  head: 25,
  tail: 40,
  middleHits: 30, // error-looking lines kept from the omitted middle
  sourceLines: 250, // a source file printed with cat/sed/head is sent whole up to this many lines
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
  // A single `&` starts a background job (or is PowerShell's call operator), but not in `2>&1` or `&>`.
  return String(command).split(/;|&&|\|\||\||(?<![<>&])&(?![&>])|\r?\n/).map((s) => s.trim()).filter(Boolean);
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
export function npxDownloads(segment, cwd, unmask) {
  if (!unmask) {
    const quotes = maskQuotes(segment);
    segment = quotes.masked;
    unmask = quotes.unmask;
  }
  const words = commandWords(segment, unmask);
  let at = 1;
  if (/^npm(?:\.cmd|\.exe)?$/i.test(words[0] || "")) {
    while (at < words.length && words[at].startsWith("-")) {
      if (PM_ARG_FLAGS.test(words[at])) at++;
      at++;
    }
    if (!/^(exec|x)$/i.test(words[at] || "")) return false;
    at++;
  } else if (!/^npx(?:\.cmd|\.exe)?$/i.test(words[0] || "")) return false;
  for (let i = at; i < words.length; i++) {
    const w = words[i];
    if (/^(--yes|-y|-p(?:=.*)?|--package(?:=.*)?)$/.test(w)) return true;
    if (/^(--no-install|--no|--offline)$/.test(w)) return false;
    if (PM_ARG_FLAGS.test(w) || /^(--call|-c)$/.test(w)) {
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    if (/^@?[^@\s]+@/.test(w)) return true; // pkg@version is always fetched
    const bin = w.startsWith("@") ? w.split("/")[1] || w : w;
    return !hasLocalBin(bin, cwd);
  }
  return false;
}

function quoteEnd(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (quote === '"' && /[`\\]/.test(text[i])) { i++; continue; }
    if (quote === '"' && text.startsWith("$(", i)) { i = substitutionEnd(text, i) - 1; continue; }
    if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") { i++; continue; }
      return i + 1;
    }
  }
  return text.length;
}

function substitutionEnd(text, start) {
  let depth = 1;
  for (let i = start + 2; i < text.length; i++) {
    if (text[i] === "'" || text[i] === '"') { i = quoteEnd(text, i) - 1; continue; }
    if (/[`\\]/.test(text[i])) { i++; continue; }
    if (text[i] === "(") depth++;
    if (text[i] === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

function expansions(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text.startsWith("$(", i)) {
      const end = substitutionEnd(text, i);
      out.push(text.slice(i + 2, end - (text[end - 1] === ")" ? 1 : 0)));
      i = end - 1;
    } else if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i) { out.push(text.slice(i + 1, end)); i = end; }
      else i++; // PowerShell escape, not a paired bash substitution
    }
  }
  return out;
}

// Replace quoted text and here-strings with placeholders so text the command only prints, searches
// for or passes to another program (`Select-String -Pattern "npm ci"`, `node -e "..."`) is not
// treated as a command. Substitutions stay together too; their executable contents are judged separately.
export function maskQuotes(command) {
  const text = String(command);
  const saved = [];
  const keep = (m) => `"__Q${saved.push(m) - 1}__"`;
  let masked = "";
  for (let i = 0; i < text.length;) {
    let end = i;
    if (text[i] === "@" && /['"]/.test(text[i + 1] || "") && /^\r?\n/.test(text.slice(i + 2))) {
      const close = text.indexOf(`\n${text[i + 1]}@`, i + 2);
      end = close < 0 ? text.length : close + 3;
    } else if (text[i] === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      // A comment: neither a command nor the start of a quote (`# don't ...`).
      const eol = text.slice(i).search(/\r?\n/);
      end = eol < 0 ? text.length : i + eol;
    } else if (text[i] === "'" || text[i] === '"') end = quoteEnd(text, i);
    else if (text.startsWith("$(", i)) end = substitutionEnd(text, i);
    else if (text[i] === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i) end = close + 1;
    }
    if (end > i) { masked += keep(text.slice(i, end)); i = end; }
    else masked += text[i++];
  }
  const restore = (t) => t.replace(/"__Q(\d+)__"/g, (_, i) => saved[Number(i)]);
  const unmask = (t) => restore(t).replace(/^["']|["']$/g, "");
  const executable = (t) => [...t.matchAll(/"__Q(\d+)__"/g)].flatMap((m) => {
    const value = saved[Number(m[1])];
    if (value.startsWith("$(") || value.startsWith("`")) return expansions(value);
    if (value.startsWith('"') || value.startsWith('@"')) return expansions(value);
    return [];
  });
  return { masked, unmask, restore, executable };
}

// Commands that run inside another command: `bash -c "..."`, `powershell -Command "..."`, `$( ... )`.
export function nestedCommands(command) {
  const text = String(command);
  const { masked, unmask, restore, executable } = maskQuotes(text);
  const out = executable(masked);
  const tokens = commandWords(unwrap(masked));
  const words = tokens.map(unmask);
  if (/^(bash|sh|zsh|wsl|powershell|pwsh|cmd)(?:\.exe)?$/i.test(words[0] || "")) {
    const at = words.findIndex((w, i) => i > 0 && /^(?:-\w*c|-Command|\/c|--)$/i.test(w));
    if (at > 0) {
      // Unix -c consumes one script; later arguments are $0, $1, ... rather than commands.
      const unixScript = /^(bash|sh|zsh)(?:\.exe)?$/i.test(words[0]) && /^-\w*c$/i.test(words[at]);
      out.push(unixScript ? words[at + 1] : [words[at + 1], ...tokens.slice(at + 2).map(restore)].join(" "));
    }
  }
  return out.map((c) => (c || "").trim()).filter((c) => c && c !== text.trim());
}

// `npm --prefix web install`, `pnpm -C web add x`, `npm "install"`: skip flags, read the subcommand.
const PM = /^(npm|pnpm|yarn|bun|cnpm)(\.cmd|\.exe)?$/i;
// Flags of the package manager whose next word is a directory (the commands then run there).
const PM_DIR_FLAGS = /^(--prefix|--cwd|--dir|-C)$/;
const PM_ARG_FLAGS = /^(--prefix|-C|--cwd|--dir|--filter|-F|-w|--workspace|--cache|--registry|--store-dir|--modules-folder)$/;
const PM_INSTALL = /^(install|i|ci|add|update|upgrade|up)$/i;
// Split before restoring quotes: a quoted directory or executable is exactly one argument.
function commandWords(seg, unmask = (t) => t) {
  return seg.replace(/[()]/g, " ").replace(/^&\s*/, "").split(/\s+/).filter(Boolean).map(unmask);
}
// Returns "install", "download", or null. `(install)` and `(run) (dev)` are the quoted forms after unmasking.
function pmIntent(seg, unmask = (t) => t) {
  const words = commandWords(seg, unmask);
  if (!PM.test(words[0] || "")) return null;
  let ran = false; // after `run`, the next word is a script name even when it is `ci` or `update`
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (PM_ARG_FLAGS.test(w)) {
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    if (w.startsWith("#")) break;
    if (!ran && PM_INSTALL.test(w)) return "install";
    if (!ran && /^run$|^run-script$|^exec$/i.test(w)) { // `npm run <script>`: read the next word
      ran = true;
      continue;
    }
    if (!ran && /^dlx$|^create$/i.test(w)) return "download";
    if (/^[a-z][\w.:-]*$/i.test(w)) return "script:" + w; // `pnpm dev`, `yarn serve`
    return null;
  }
  // Bare `yarn` (also with flags) installs; `yarn --version` / `yarn --help` do not.
  if (!ran && /^yarn/i.test(words[0]) && !words.some((w) => /^(-v|--version|-h|--help)$/i.test(w))) return "install";
  return null;
}

const CD = /^(?:cd|chdir|pushd|Set-Location|sl)(?:\s+-Path)?\s+(\S.*?)\s*$/i;
const WRAPPERS = /^(?:sudo|command|time|env|nohup|exec|&|[a-z_]\w*=\S*)\s+/i; // includes `PORT=3000 npm run dev`

// The directory a package-manager segment actually runs in (`npm --prefix web run dev` runs in web).
// Falls back to the current directory (a relative path is resolved against it).
function pmDir(seg, dir, unmask) {
  const words = commandWords(seg, unmask);
  let found = null;
  if (PM.test(words[0] || "") || /^npx(?:\.cmd|\.exe)?$/i.test(words[0] || "")) {
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (PM_DIR_FLAGS.test(w)) {
        found = words[i + 1] || null;
        break;
      }
      if (/^(--prefix|--cwd|--dir)=/.test(w)) { found = w.slice(w.indexOf("=") + 1); break; }
      if (PM_ARG_FLAGS.test(w)) { i++; continue; }
      if (w.startsWith("-")) continue;
      break;
    }
  }
  const base = dir ? resolve(dir) : null;
  return found && base ? resolve(base, found) : base;
}


// Strips harmless wrappers (`sudo npm ci`, `& npm ci`) so the first real word decides the rules.
function unwrap(seg) {
  let s = seg.trim();
  for (let i = 0; i < 12; i++) {
    if (WRAPPERS.test(s)) s = s.replace(WRAPPERS, "");
    else break;
  }
  return s;
}

// Visits each command segment with the directory it runs in (following `cd sub`, `Set-Location sub`,
// `pushd sub`), so `cd web && npx next lint` finds web/node_modules.
function walk(command, cwd, visit) {
  const { masked, unmask, restore } = maskQuotes(command);
  let dir = cwd;
  for (const seg of segments(masked)) {
    const r = visit?.(seg, dir, unmask, restore);
    if (r) return r;
    const cd = seg.match(CD);
    if (cd) {
      if (dir) dir = resolve(dir, unmask(cd[1]));
    }
  }
  return { dir };
}

// The directory a command finally runs in (after its `cd` segments).
export function commandDir(command, cwd) {
  return walk(command, cwd, null).dir;
}

// A heredoc body is data (`cat > README.md <<'EOF'`), not commands, unless a shell reads it
// (`bash <<EOF`, `cat <<EOF | sh`). Command substitutions in an unquoted heredoc still run, so they stay.
const HEREDOC = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_]\w*))/;
const HEREDOC_SHELL = /(^|[\s;|&(\/])(bash|sh|zsh|dash|ksh|wsl|pwsh|powershell|cmd|ssh|xargs|eval|source)(\.exe)?(?=$|[\s;|&)<])/i;
const QUOTED_SHELL = /(^|[\\/])(bash|sh|zsh|dash|ksh|wsl|pwsh|powershell|cmd|ssh)(\.exe)?$/i;
// `cd "/work/open source/app"; cat > a.md <<'EOF'`: a word inside a quoted path is no shell, a quoted
// path to one (`"C:/Program Files/Git/bin/bash.exe" <<EOF`) is.
const unquotedWords = (line) => line.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, a, b) => (QUOTED_SHELL.test(a ?? b) ? " bash " : '""'));
export function dropHeredocText(command) {
  if (!command.includes("<<")) return command;
  const lines = command.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const m = HEREDOC.exec(lines[i]);
    if (!m || lines[i][m.index - 1] === "<" || HEREDOC_SHELL.test(unquotedWords(lines[i]))) continue;
    const before = lines[i].slice(0, m.index).replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "");
    if (/['"]/.test(before)) continue; // the << is inside a quoted string
    const word = m[2] ?? m[3] ?? m[4];
    const end = lines.findIndex((l, n) => n > i && (m[1] ? l.replace(/^\t+/, "") : l) === word);
    if (end < 0) continue;
    if (m[4] && !m[0].includes("\\")) out.push(...expansions(lines.slice(i + 1, end).join("\n")));
    i = end;
  }
  return out.join("\n");
}

export function blockedReason(command, { cwd, blockInstall = true, blockDevServer = true, blockBuild = false } = {}) {
  if (typeof command !== "string" || !command.trim()) return null;
  const found = walk(dropHeredocText(command), cwd, (raw, dir, unmask, restore) => {
    // Nested scripts/substitutions run in this segment's cwd, not the command's initial directory.
    for (const inner of nestedCommands(restore(raw))) {
      const why = blockedReason(inner, { cwd: dir, blockInstall, blockDevServer, blockBuild });
      if (why) return { why };
    }
    const seg = unwrap(raw);
    if (TEXT_ONLY.test(seg) || CD.test(seg)) return null;
    const intent = pmIntent(seg, unmask);
    if (intent === "install" && blockInstall) return { why: "package install" };
    if (intent === "download" && blockInstall) return { why: "package download" };
    if ((intent === "script:dev" || DEV_SCRIPTS.test(intent?.slice(7) ?? "")) && blockDevServer) return { why: "dev server (never exits)" };
    if ((intent === "script:build" || BUILD_SCRIPT.test(intent?.slice(7) ?? "")) && blockBuild) return { why: "full build" };
    if (blockInstall) {
      for (const r of INSTALL_RULES) if (r.re.test(seg)) return { why: r.why };
      if (npxDownloads(seg, pmDir(seg, dir, unmask), unmask)) return { why: "package download (npx package not installed locally)" };
    }
    if (blockDevServer) for (const r of DEV_RULES) if (r.re.test(seg)) return { why: r.why };
    if (blockBuild) for (const r of BUILD_RULES) if (r.re.test(seg)) return { why: r.why };
    return null;
  });
  return found.why ?? null;
}

// Both hosts use 1-based offsets; omitted/zero offsets begin at line 1. Keep ranges half-open.
export function readRange(args, defaultLimit = 2000) {
  const start = Number.isFinite(args?.offset) ? Math.max(1, args.offset) : 1;
  const limit = Number.isFinite(args?.limit) && args.limit > 0 ? args.limit : defaultLimit;
  return { start, end: start + limit };
}

// Only standalone host notices, never source lines that happen to mention "truncated".
const READ_TRUNCATION_NOTICE = /^[ \t]*(?:\[Output truncated\. Continue reading with offset: (\d+)\]|\(Output truncated(?: at \d+ bytes\. Use 'offset' parameter to read beyond line |\. Read beyond line )(\d+)\))[ \t]*\r?$/im;

// Unpaged reads retain the host's complete-range contract. Paged reads need a continuation backed
// by delivered lines relative to the offset, never by character count or an absolute line number.
export function deliveredReadRange(text, pending, ...metadata) {
  const metas = metadata.filter((m) => m && typeof m === "object");
  const points = metas.map((m) => m.next).filter(Number.isFinite);
  const notice = typeof text === "string" ? text.match(READ_TRUNCATION_NOTICE) : null;
  const paged = points.length > 0 || metas.some((m) => m.truncated === true) || Boolean(notice);
  if (typeof text !== "string" || !/\S/.test(text)) return { paged, end: null };
  if (!paged) return { paged, end: pending.end };
  if (notice) points.push(Number(notice[1] ?? notice[2]));
  const next = points.length ? Math.min(...points) : NaN;
  if (!Number.isFinite(next) || next <= pending.start) return { paged, end: null };
  const end = Math.min(pending.end, next);
  const body = (notice ? text.slice(0, notice.index) : text).trimEnd();
  const lines = body ? body.split(/\r?\n/).length : 0;
  return { paged, end: lines >= end - pending.start ? end : null };
}

// Union only live, same-content deliveries. Keep their original ages in storage: joining a fresh
// adjacent range must not revive expired coverage. Sorting a copy also handles out-of-order reads.
export function readRangeCovered(ranges, { start, end, mtimeMs }, { calls, now, withinCalls, withinMs }) {
  const live = ranges.filter((r) => r.mtimeMs === mtimeMs && calls - r.call <= withinCalls && now - r.at <= withinMs);
  live.sort((a, b) => a.start - b.start);
  let covered = start;
  for (const range of live) {
    if (range.start > covered) return false;
    covered = Math.max(covered, range.end);
    if (covered >= end) return true;
  }
  return false;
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

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|go|py|rb|php|rs|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|scala|dart|lua|vue|svelte|sh|bash|ps1|sql|html?|s?css|less|md|mdx|json|jsonc|ya?ml|toml|xml|graphql|proto|prisma|tf)$/i;
const SED_RANGE = /^(\d+)(?:,\+?\d+)?p$/;

/**
 * The source files a command prints and nothing else (`cd app && sed -n '40,300p' src/a.ts`), or null.
 * Logs and piped commands are command output: there the errors matter, not the order.
 * `start` is the file line the output begins at, null when several files are printed.
 */
export function sourceRead(command) {
  if (typeof command !== "string" || command.includes("<<")) return null;
  const { masked, unmask } = maskQuotes(command);
  if (/[>`]|\$\(|(?<!\|)\|(?!\|)/.test(masked)) return null;
  const files = [];
  let start = 1;
  for (const seg of segments(masked)) {
    if (CD.test(seg)) continue;
    const [name, ...args] = commandWords(seg, unmask);
    if (!/^(cat|sed|head|nl|Get-Content|gc)$/i.test(name || "")) return null;
    const sed = /^sed$/i.test(name);
    let ranged = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (sed && /^-n$|^--quiet$/.test(a)) continue;
      if (sed && !ranged) { // the script: only a plain print of one range keeps file order
        const m = SED_RANGE.exec(a);
        if (!m) return null;
        start = Number(m[1]);
        ranged = true;
        continue;
      }
      if (/^(-n|-c|-TotalCount|-First|-Head)$/i.test(a) && /^head$|^Get-Content$|^gc$/i.test(name)) { i++; continue; }
      if (/^-(Tail|Last)$/i.test(a)) return null;
      if (a.startsWith("-")) continue;
      if (!SOURCE_FILE.test(a) || LOCK_FILE.test(a)) return null;
      files.push(a);
    }
    if (sed && !ranged) return null;
  }
  return files.length ? { files, start: files.length === 1 ? start : null } : null;
}

// Cutting the middle out of source the agent asked for made it read the file again in about half of the
// cases measured, and an extra step costs more than the cut saved. So source is sent whole up to
// `sourceLines`, and above that as one continuous part that says where to go on.
function compactSource(text, lines, source, o) {
  if (lines.length <= o.sourceLines + 1 && text.length <= o.maxChars) return text;
  let n = 0;
  let used = 0;
  while (n < lines.length && n < o.sourceLines && used + lines[n].length + 1 <= o.maxChars - 400) used += lines[n++].length + 1;
  if (n < 20) return null; // very long lines: the general rules handle them
  const total = lines.length - (lines.at(-1) === "" ? 1 : 0);
  const where = source.start === null
    ? "Print the files one at a time, or a line range, to see the rest"
    : `Go on from line ${source.start + n} of ${source.files[0]}, or search it for the name you need`;
  const out = `${lines.slice(0, n).join("\n")}\n[... ${total - n} of ${total} lines omitted by ai-coding-token-optimizer; everything above is complete and in order. ${where} ...]`;
  return out.length < text.length ? out : text;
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
  const source = raw.length > o.maxLines || text.length > o.maxChars ? sourceRead(o.command) : null;
  const part = source && compactSource(text, raw, source, o);
  if (part) return part;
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
