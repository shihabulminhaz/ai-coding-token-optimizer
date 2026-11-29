// ai-coding-token-optimizer — pure helpers for the OpenCode 2.x plugin (no OpenCode imports, so
// they run under plain Node for tests).
import { existsSync } from "node:fs";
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
  return command
    .replace(/\|\s*tail\s+(?:-n\s*)?-?(\d+)\b/g, "| Select-Object -Last $1")
    .replace(/\|\s*tail\b(?!\s*-)/g, "| Select-Object -Last 10")
    .replace(/\|\s*head\s+(?:-n\s*)?-?(\d+)\b/g, "| Select-Object -First $1")
    .replace(/\|\s*head\b(?!\s*-)/g, "| Select-Object -First 10")
    .replace(/\|\s*wc\s+-l\b/g, "| Measure-Object -Line | Select-Object -ExpandProperty Lines")
    .replace(/\|\s*grep\s+((?:-[EiFv]+\s+)*)("[^"]*"|'[^']*'|[^\s|;]+)/g, (_, flags, pat) => {
      const f = flags.replace(/\s+/g, "");
      return `| Select-String -Pattern ${pat}${/i/.test(f) ? "" : " -CaseSensitive"}${/F/.test(f) ? " -SimpleMatch" : ""}${/v/.test(f) ? " -NotMatch" : ""}`;
    });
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

export function blockedReason(command, { cwd, blockInstall = true, blockDevServer = true, blockBuild = false } = {}) {
  if (typeof command !== "string" || !command.trim()) return null;
  let dir = cwd;
  for (const seg of segments(command)) {
    // Follow `cd sub`, `Set-Location sub`, `pushd sub` so `cd web && npx next lint` finds web/node_modules.
    const cd = seg.match(/^(?:cd|chdir|pushd|Set-Location|sl)(?:\s+-Path)?\s+["']?([^"']+?)["']?\s*$/i);
    if (cd) {
      if (dir) dir = resolve(dir, cd[1]);
      continue;
    }
    if (TEXT_ONLY.test(seg)) continue;
    if (blockInstall) {
      for (const r of INSTALL_RULES) if (r.re.test(seg)) return r.why;
      if (npxDownloads(seg, dir)) return "package download (npx package not installed locally)";
    }
    if (blockDevServer) for (const r of DEV_RULES) if (r.re.test(seg)) return r.why;
    if (blockBuild) for (const r of BUILD_RULES) if (r.re.test(seg)) return r.why;
  }
  return null;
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
    out =
      out.slice(0, keepHead) +
      `\n[... ${out.length - keepHead - keepTail} characters omitted by ai-coding-token-optimizer (${raw.length} lines total). Narrow the command or the range ...]\n` +
      out.slice(-keepTail);
  }
  return out.length < text.length ? out : text;
}

export const LOCK_FILE = /(^|[\\/])(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|uv\.lock)$/i;
