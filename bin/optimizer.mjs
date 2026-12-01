#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rmdir, stat, writeFile, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const command = args[0] || "help";
// Flags that take a value ("--flag value" or "--flag=value"); their values are never the target path.
const VALUE_FLAGS = new Set(["--session", "--compare", "--db", "--dir", "--max"]);
function parseArgs(list) {
  const positional = [];
  const values = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0 && VALUE_FLAGS.has(a.slice(0, eq))) {
      values[a.slice(0, eq)] = a.slice(eq + 1);
    } else if (VALUE_FLAGS.has(a)) {
      values[a] = list[i + 1];
      i++;
    } else if (!a.startsWith("-")) {
      positional.push(a);
    }
  }
  return { positional, values };
}
const parsed = parseArgs(args.slice(1));
const positionalPath = parsed.positional[0];
const target = resolve(positionalPath || process.cwd());
const yes = args.includes("--yes");
const dryRun = args.includes("--dry-run");
const jsonOut = args.includes("--json");
const withSpeed = args.includes("--with-speed");
const withRules = args.includes("--with-rules");
const withKiloPlugin = args.includes("--with-kilo-plugin");
const withIgnore = args.includes("--with-ignore");
const withOpencodePlugin = args.includes("--with-opencode-plugin") || args.includes("--with-opencode-v2-plugin");
const withClaudeHooks = args.includes("--with-claude-hooks");
// OpenCode 2.x discovers plugin directories under .opencode/plugins/ by itself (no opencode.json edit).
const OPENCODE_PLUGIN_DEST = ".opencode/plugins/ai-coding-token-optimizer";
const CLAUDE_HOOKS_DEST = ".claude/hooks/ai-coding-token-optimizer";
const RUNTIME_SHARED = ["core.js", "diagnostics.js"];
const RUNTIME_PACKAGE_JSON = '{\n  "type": "module",\n  "private": true\n}\n';
const CLAUDE_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/ai-coding-token-optimizer/hooks.mjs"';
const CLAUDE_HOOK_MARK = "ai-coding-token-optimizer/hooks.mjs";

const VERSION = "2.6.1";
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Optional rule files copied into the target only on explicit opt-in.
const RULES_DIR = "docs/map/rules";
const RUNTIME_RULES = ["large-file-guard.md", "terminal-output.md", "duplicate-read.md", "context-checkpoint.md", "browser-check.md"];
const SPEED_RULES = ["parallel-worktrees.md"];
const BROWSER_CHECK_SRC = ["scripts", "browser-check.mjs"];
const BROWSER_CHECK_DEST = "docs/map/scripts/browser-check.mjs";
// Kilo Code / OpenCode load every .js/.ts file in the project plugin folder at start.
const KILO_PLUGIN_SRC = ["plugins", "kilo", "ai-coding-token-optimizer.js"];
const KILO_PLUGIN_DEST = ".kilo/plugin/ai-coding-token-optimizer.js";
const markerStart = "<!-- ai-coding-token-optimizer:start -->";
const markerEnd = "<!-- ai-coding-token-optimizer:end -->";
const EXCLUDED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "coverage", ".turbo",
  ".venv", "vendor", "__pycache__", ".parcel-cache", ".output", "out", "storage", "tmp",
  // Agent state folders: never project source, and the Kilo plugin writes its log here.
  ".kilo", ".kilocode", ".opencode"
]);
// Noise prefixes: never emit evidence from these subtrees but do not exclude real source.
// walk() still traverses them briefly, scanEvidence filters them; EXCLUDED_PREFIXES handles .kilo/worktrees
// which walk() would otherwise descend into as ".kilo" top file scan.
const EXCLUDED_PREFIXES = [
  ".kilo/worktrees/",
  ".next/",
  "out/",
  "dist/",
  "build/",
  ".turbo/",
  "coverage/",
  ".claude/hooks/ai-coding-token-optimizer/",
];

/* ---------- basic helpers (preserved from v2.1) ---------- */
function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
function log(message) {
  console.log(message);
}
function safeManifestPath(value) {
  if (typeof value !== "string" || !value || value.startsWith("/") || value.includes(":")) return false;
  const normalized = value.replaceAll("\\", "/");
  return !normalized.split("/").includes("..");
}
async function assertTargetDirectory(dir) {
  let info;
  try {
    info = await stat(dir);
  } catch {
    throw new Error(`Target does not exist: ${dir}`);
  }
  if (!info.isDirectory()) throw new Error(`Target is not a directory: ${dir}`);
}
async function walk(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    // Hard-exclude .kilo/worktrees at traversal time — it contains full repo copies
    if (entry.name === ".kilo") {
      const kiloPath = join(dir, entry.name);
      try {
        const sub = await readdir(kiloPath, { withFileTypes: true });
        for (const e2 of sub) {
          if (e2.name === "worktrees") continue;
          const p2 = join(kiloPath, e2.name);
          if (e2.isDirectory()) await walk(p2, out);
          else if (e2.isFile()) out.push(p2);
        }
      } catch {}
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}
function isExcludedPrefix(rel) {
  return EXCLUDED_PREFIXES.some((pre) => rel === pre.slice(0, -1) || rel.startsWith(pre));
}
async function listRootDirectories(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isDirectory() && !EXCLUDED_DIRS.has(e.name)).map((e) => e.name);
}
async function packageWorkspaces(dir) {
  const result = { monorepo: false, packages: [] };
  const packageJsonPath = join(dir, "package.json");
  if (existsSync(packageJsonPath)) {
    try {
      const pkg = JSON.parse(await readFile(packageJsonPath, "utf8"));
      const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : Array.isArray(pkg.workspaces?.packages) ? pkg.workspaces.packages : [];
      if (workspaces.length) result.monorepo = true;
    } catch {
      // Ignore malformed package.json during profiling.
    }
  }
  for (const root of ["packages", "apps"]) {
    const rootPath = join(dir, root);
    if (!existsSync(rootPath)) continue;
    const entries = await readdir(rootPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name)) continue;
      const packagePath = join(rootPath, entry.name);
      let name = entry.name;
      let description = "";
      const childPackageJson = join(packagePath, "package.json");
      if (existsSync(childPackageJson)) {
        try {
          const pkg = JSON.parse(await readFile(childPackageJson, "utf8"));
          name = pkg.name || name;
          description = pkg.description || "";
        } catch {
          // Keep directory name if package.json is malformed.
        }
      }
      result.packages.push({ path: `${root}/${entry.name}`, name, description });
    }
  }
  if (result.packages.length) result.monorepo = true;
  if (existsSync(join(dir, "pnpm-workspace.yaml"))) result.monorepo = true;
  if (existsSync(join(dir, "turbo.json")) || existsSync(join(dir, "nx.json")) || existsSync(join(dir, "lerna.json"))) result.monorepo = true;
  return result;
}
async function profile(dir) {
  await assertTargetDirectory(dir);
  const files = await walk(dir);
  // Exclude optimizer-owned files so re-running doesn't inflate count (determinism)
  const ownedPrefixes = ["docs/map/", ".ai-coding-token-optimizer.json", ".kilocodeignore"];
  let manifest = null;
  try { manifest = await readManifest(join(dir, ".ai-coding-token-optimizer.json")); } catch {}
  const own = await pristineOwnedFiles(dir, manifest);
  let filtered = files.filter((p) => {
    const rel = relative(dir, p).replaceAll(sep, "/");
    if (own.has(rel) || isExcludedPrefix(rel) || ownedPrefixes.some((pre) => rel === pre || rel.startsWith(pre))) return false;
    return true;
  });
  // Also exclude AGENTS.md if it is purely optimizer block (created by first run)
  const agentsPath = join(dir, "AGENTS.md");
  if (existsSync(agentsPath)) {
    try {
      const txt = await readFile(agentsPath, "utf8");
      // Pure optimizer block (any option variant): nothing outside the markers.
      const body = txt.trim();
      if (body.startsWith(markerStart) && body.endsWith(markerEnd) && body.indexOf(markerEnd) === body.length - markerEnd.length) {
        filtered = filtered.filter((p) => relative(dir, p).replaceAll(sep, "/") !== "AGENTS.md");
      }
    } catch {}
  }
  const n = filtered.length;
  const size = n <= 200 ? "small" : n <= 500 ? "medium" : "large";
  const names = new Set(filtered.map((p) => relative(dir, p).replaceAll(sep, "/")));
  const roots = new Set(await listRootDirectories(dir));
  const has = (...paths) => paths.some((candidate) => names.has(candidate) || [...names].some((n) => n.startsWith(candidate + "/")));
  const workspaces = await packageWorkspaces(dir);
  return {
    files: n,
    size,
    monorepo: workspaces.monorepo,
    packages: workspaces.packages,
    packageJson: has("package.json"),
    db: has("supabase/migrations", "migrations", "prisma/schema.prisma", "drizzle"),
    auth: has("src/auth", "app/auth", "pages/api/auth", "middleware/auth", "auth", "supabase"),
    operations: has(".github/workflows", "Dockerfile", "docker-compose.yml", "vercel.json", "fly.toml", "render.yaml"),
    content: has("content", "cms", "posts"),
    generated: has("generated", "__generated__")
      || roots.has("dist") || roots.has("build")
  };
}
async function readManifest(manifestPath) {
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    throw new Error(`Invalid installer manifest: ${manifestPath}`);
  }
}
async function writeIfMissing(path, fileContent, created, createdState) {
  if (existsSync(path)) return false;
  if (!dryRun) {
    await mkdir(resolve(path, ".."), { recursive: true });
    await writeFile(path, fileContent, "utf8");
  }
  const rel = relative(target, path).replaceAll(sep, "/");
  created.add(rel);
  createdState[rel] = { sha256: sha256(fileContent) };
  return true;
}
function appendBlock(current, block) {
  if (current.includes(markerStart)) return { changed: false, content: current };
  const trimmed = current.replace(/\s*$/, "");
  return { changed: true, content: trimmed + "\n\n" + block + "\n" };
}
function removeMarkedBlock(current) {
  const start = current.indexOf(markerStart);
  const end = current.indexOf(markerEnd);
  if (start < 0 || end < start) return { changed: false, content: current };
  const before = current.slice(0, start).replace(/\s*$/, "");
  const after = current.slice(end + markerEnd.length).replace(/^\s*/, "");
  const next = [before, after].filter(Boolean).join("\n\n");
  return { changed: true, content: next ? next + "\n" : "" };
}
/** Native import line: Claude Code uses `@AGENTS.md`, Gemini CLI resolves `@./AGENTS.md`. */
function importLineFor(rel, canonical) {
  return `@${rel === "GEMINI.md" ? "./" : ""}${canonical}`;
}
function hasImportOf(text, canonical) {
  return text.split(/\r?\n/).some((line) => line.trim() === `@${canonical}` || line.trim() === `@./${canonical}`);
}
/** Remove one exact line (and its line break) without touching the file's other bytes or line endings. */
function removeExactLine(text, line) {
  const escaped = line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|\\n)${escaped}(\\r?\\n|$)`);
  const m = re.exec(text);
  if (!m) return { changed: false, content: text };
  return { changed: true, content: text.slice(0, m.index) + m[1] + text.slice(m.index + m[0].length) };
}
/**
 * Paths this tool installed that still match what it wrote, plus a .claude/settings.json that holds
 * nothing but our hooks. They are excluded from the profile and evidence, so re-runs are stable;
 * once the user edits one it counts as project content again.
 */
async function pristineOwnedFiles(dir, manifest) {
  const own = new Set();
  for (const rel of manifest?.managed || []) {
    const hash = manifest.createdState?.[rel]?.sha256;
    if (!hash || !safeManifestPath(rel)) continue;
    try {
      if (sha256(await readFile(join(dir, rel), "utf8")) === hash) own.add(rel);
    } catch {}
  }
  if (manifest?.options?.claudeHooks) {
    try {
      const cfg = JSON.parse(await readFile(join(dir, ".claude", "settings.json"), "utf8"));
      const hooks = cfg && typeof cfg.hooks === "object" ? cfg.hooks : {};
      const onlyOurs = Object.keys(cfg).every((k) => k === "hooks") && Object.values(hooks).every((list) =>
        Array.isArray(list) && list.every((m) => (m.hooks || []).every((h) => String(h.command || "").includes(CLAUDE_HOOK_MARK))));
      if (onlyOurs) own.add(".claude/settings.json");
    } catch {}
  }
  return own;
}
/** Replace the existing marked block in place (used when install options change the block). */
function replaceMarkedBlock(current, block) {
  const start = current.indexOf(markerStart);
  const end = current.indexOf(markerEnd);
  if (start < 0 || end < start) return { changed: false, content: current };
  const next = current.slice(0, start) + block + current.slice(end + markerEnd.length);
  return { changed: next !== current, content: next };
}
async function modifyEntry(path, block, modifiedEntries, pointerOnly = false) {
  const current = await readFile(path, "utf8");
  const result = current.includes(markerStart) ? replaceMarkedBlock(current, block) : appendBlock(current, block);
  if (result.changed) {
    if (!dryRun) await writeFile(path, result.content, "utf8");
    const rel = relative(target, path).replaceAll(sep, "/");
    modifiedEntries.add(rel);
    log(`Updated existing ${rel}.`);
  }
}
/** Entry file created by the installer: refresh its block, keeping the stored hash in sync while pristine. */
async function refreshCreatedEntry(path, block, createdState) {
  const rel = relative(target, path).replaceAll(sep, "/");
  const current = await readFile(path, "utf8");
  const result = replaceMarkedBlock(current, block);
  if (!result.changed) return;
  const wasPristine = createdState[rel]?.sha256 === sha256(current);
  if (!dryRun) await writeFile(path, result.content, "utf8");
  if (wasPristine) createdState[rel] = { sha256: sha256(result.content) };
  log(`Updated ${rel}`);
}

/* ---------- v2.2: evidence-based helpers ---------- */
const SENSITIVE_BASENAMES = new Set([".env", ".env.local", ".env.production", ".env.development", ".env.test"]);
const SENSITIVE_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".kdbx"];
function isSensitiveRelPath(rel) {
  const lower = rel.toLowerCase();
  const base = lower.split("/").pop();
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (base === ".env.example") return false; // example is safe to mention, never read secrets
  if (SENSITIVE_SUFFIXES.some((s) => lower.endsWith(s))) return true;
  if (lower.includes("/.env")) return true;
  return false;
}
function isProbablySecretKeyValue(text) {
  // Heuristic: do not emit raw secret-looking assignments
  return false;
}
async function safeReadSnippet(absPath, maxBytes = 8192) {
  try {
    const st = await stat(absPath);
    if (st.size > 200_000) return (await readFile(absPath, "utf8")).slice(0, maxBytes);
    const txt = await readFile(absPath, "utf8");
    return txt.length > maxBytes ? txt.slice(0, maxBytes) : txt;
  } catch {
    return "";
  }
}
function sortedUnique(arr) {
  return [...new Set(arr)].sort();
}
function capList(arr, limit = 20) {
  const s = [...arr].sort();
  if (s.length <= limit) return s;
  return [...s.slice(0, limit), `… +${s.length - limit} more`];
}
function relSort(files, dir) {
  return files.map((p) => relative(dir, p).replaceAll(sep, "/")).sort();
}
function detectStacks(namesSet, packageJsonText) {
  const stacks = [];
  const hasPkg = (dep) => packageJsonText && packageJsonText.includes(`"${dep}"`);
  // Filesystem signals
  if ([...namesSet].some((n) => n.startsWith("pages/") || n.startsWith("src/pages/") || n.includes("/pages/")) && hasPkg("next")) stacks.push("Next.js");
  else if (hasPkg("next")) stacks.push("Next.js");
  else if (hasPkg("react") || hasPkg("react-dom")) stacks.push("React");
  if (hasPkg("@supabase/supabase-js") || [...namesSet].some((n) => n.includes("supabase/"))) stacks.push("Supabase");
  if ([...namesSet].some((n) => n.includes("prisma/schema.prisma"))) stacks.push("Prisma");
  if (hasPkg("drizzle-orm") || [...namesSet].some((n) => n.includes("drizzle"))) stacks.push("Drizzle");
  if (existsSyncText(namesSet, "wp-config.php") || [...namesSet].some((n) => n.includes("wp-content/"))) stacks.push("WordPress/PHP");
  if ([...namesSet].some((n) => n.endsWith("pyproject.toml") || n.endsWith("requirements.txt") || n.endsWith("Pipfile"))) stacks.push("Python");
  if (hasPkg("vue") || hasPkg("nuxt")) stacks.push("Vue/Nuxt");
  if ([...namesSet].some((n) => n.endsWith("Cargo.toml"))) stacks.push("Rust");
  if ([...namesSet].some((n) => n.endsWith("go.mod"))) stacks.push("Go");
  if ([...namesSet].some((n) => n.endsWith("next.config.mjs") || n.endsWith("next.config.js"))) { if (!stacks.includes("Next.js")) stacks.push("Next.js"); }
  if (hasPkg("vite") || [...namesSet].some((n) => n.includes("vite.config."))) stacks.push("Vite");
  return sortedUnique(stacks);
}
function existsSyncText(namesSet, rel) {
  return namesSet.has(rel);
}

/** Pure helpers for route derivation — tested indirectly via scanEvidence */
const NEXT_SPECIAL_FILES = new Set(["_app", "_document", "_error", "404", "500"]);
function isNextSpecialPagesFile(rel) {
  // rel like pages/foo/bar.tsx — check basename without ext
  const base = rel.split("/").pop().replace(/\.(tsx|ts|js|jsx)$/, "");
  return NEXT_SPECIAL_FILES.has(base);
}
function routeFromPagesFile(p) {
  // p is like pages/index.tsx, pages/admin/orders.tsx, pages/foo/[id].tsx, pages/foo/[...slug].tsx
  let r = p.slice("pages/".length).replace(/\.(tsx|ts|js|jsx)$/, "");
  if (r === "index") return { route: "/", kind: "page" };
  if (r.endsWith("/index")) r = r.slice(0, -"/index".length);
  // Preserve Next.js dynamic segments but normalize for readability
  // [id] -> :id, [...slug] -> *, [[...slug]] -> *, [...param] -> *, [..] kept explicitly
  r = r.split("/").map((seg) => {
    if (seg.startsWith("[[...") && seg.endsWith("]]")) return "*";
    if (seg.startsWith("[...") && seg.endsWith("]")) return "*";
    if (seg.startsWith("[") && seg.endsWith("]")) return ":" + seg.slice(1, -1);
    return seg;
  }).join("/");
  return { route: "/" + r, kind: "page" };
}
const APP_ROUTE_FILE = /(?:^|\/)app\/(?:(.*)\/)?(page|route)\.(tsx|ts|jsx|js)$/;
function routeFromAppFile(p) {
  // p like app/page.tsx, app/(shop)/cart/page.tsx, src/app/api/foo/route.ts
  const m = p.match(APP_ROUTE_FILE);
  if (!m) return null;
  const isRoute = m[2] === "route";
  const segs = (m[1] || "").split("/").filter(Boolean)
    // Route groups "(name)" and parallel slots "@name" are not URL segments.
    .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")") && !seg.startsWith("(.")) && !seg.startsWith("@"))
    .map((seg) => {
      if (seg.startsWith("[[...") && seg.endsWith("]]")) return "*";
      if (seg.startsWith("[...") && seg.endsWith("]")) return "*";
      if (seg.startsWith("[") && seg.endsWith("]")) return ":" + seg.slice(1, -1);
      return seg;
    });
  return { route: "/" + segs.join("/") + (isRoute ? " (route)" : ""), kind: isRoute ? "route" : "page" };
}

/** Scan all evidence deterministically; bounded reads, safe paths */
async function scanEvidence(dir, allRelSorted, namesSet) {
  // allRelSorted is already sorted relative paths; filter noise prefixes deterministically
  // walk() already skips .kilo/worktrees at FS level, but also guard against leaked prefixes / .next / out etc.
  const filteredSorted = allRelSorted.filter((p) => !isExcludedPrefix(p) && !p.startsWith(".kilo/worktrees/"));
  const evidence = {
    stacks: [],
    topDirs: [],
    routes: [],
    routeFiles: [],
    components: [],
    hooks: [],
    services: [],
    supabase: { migrationsDir: null, migrationFiles: [], functions: [], clientPath: null, typesPath: null, configPath: null, projectRefHint: null },
    auth: { entryPoints: [], hooks: [], providers: [], middleware: [], protectedRoutes: [], roleDefs: [], helpers: [], rlsHints: [] },
    db: { tables: [], types: [], rlsFiles: [] },
    api: { supabaseFunctions: [], apiRoutes: [], edgeFunctions: [] },
    operations: { workflows: [], dockerfiles: [] },
    countsByDir: {},
  };

  // counts by top-level dir (only dirs, not root files)
  const counts = {};
  for (const rel of allRelSorted) {
    if (!rel.includes("/")) continue;
    const top = rel.split("/")[0];
    if (!top) continue;
    counts[top] = (counts[top] || 0) + 1;
  }
  // Determinism: exclude generated optimizer docs from evidence counts so re-running doesn't change counts
  // Otherwise docs/map/ files would inflate Files: N on second run -> non-deterministic diff
  for (const k of Object.keys(counts)) {
    if (k === "docs") {
      // Recompute docs count without managed map dir to keep stable
      const managedPrefix = "docs/map/";
      const nonManagedDocs = allRelSorted.filter((p) => p.startsWith("docs/") && !p.startsWith(managedPrefix)).length;
      if (nonManagedDocs === 0) delete counts[k];
      else counts[k] = nonManagedDocs;
    }
  }
  // Include empty dirs that exist on disk but contain no counted files (e.g. empty src/) — only on first run before docs/maps exist, keep stable
  try {
    const rootEntries = await readdir(dir, { withFileTypes: true });
    for (const e of rootEntries) {
      if (e.isDirectory() && !EXCLUDED_DIRS.has(e.name) && !(e.name in counts)) {
        if (["src", "app", "pages", "lib", "components"].includes(e.name)) {
          counts[e.name] = 0;
        }
      }
    }
  } catch {}
  evidence.countsByDir = counts;
  evidence.topDirs = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k}/ (${v} files)`);

  // package.json text for stack detection
  let pkgText = "";
  try { pkgText = await readFile(join(dir, "package.json"), "utf8"); } catch {}
  evidence.stacks = detectStacks(namesSet, pkgText);

  // Supabase detection — use filtered set so worktree copies don't appear
  const E = filteredSorted;
  const migrationCandidates = ["supabase/migrations", "migrations"];
  for (const cand of migrationCandidates) {
    const found = E.filter((p) => p.startsWith(cand + "/") && p.endsWith(".sql"));
    if (found.length) {
      evidence.supabase.migrationsDir = cand;
      evidence.supabase.migrationFiles = found.slice(0).sort();
      break;
    }
  }
  if (!evidence.supabase.migrationsDir && E.some((p) => p === "prisma/schema.prisma")) {
    evidence.supabase.migrationsDir = "prisma";
  }
  evidence.supabase.functions = E.filter((p) => p.startsWith("supabase/functions/") && p.endsWith("index.ts")).sort();
  const clientCandidates = ["src/integrations/supabase/client.ts", "src/lib/supabase.ts", "src/supabase/client.ts", "lib/supabase.ts", "supabase/client.ts", "utils/supabase.ts"];
  for (const c of clientCandidates) if (namesSet.has(c)) { evidence.supabase.clientPath = c; break; }
  if (!evidence.supabase.clientPath) {
    const fuzzy = E.find((p) => p.includes("supabase") && p.endsWith("client.ts"));
    if (fuzzy) evidence.supabase.clientPath = fuzzy;
  }
  const typesCandidates = ["src/integrations/supabase/types.ts", "src/types/supabase.ts", "types/supabase.ts", "supabase/types.ts", "lib/supabase/types.ts"];
  for (const c of typesCandidates) if (namesSet.has(c)) { evidence.supabase.typesPath = c; break; }
  if (!evidence.supabase.typesPath) {
    const fuzzy = E.find((p) => p.includes("supabase") && p.endsWith("types.ts"));
    if (fuzzy) evidence.supabase.typesPath = fuzzy;
  }
  if (namesSet.has("supabase/config.toml")) evidence.supabase.configPath = "supabase/config.toml";

  // Routes: Next.js filesystem routes vs Vite/React Router SPA pages
  const isNextJs = evidence.stacks.includes("Next.js");
  const hasReactRouter = /"react-router(?:-dom)?"/.test(pkgText);
  const hasCanonicalPages = E.some((p) => p.startsWith("pages/") && /\.(tsx|ts|js|jsx)$/.test(p));
  const hasSrcPages = E.some((p) => p.startsWith("src/pages/") && /\.(tsx|ts|js|jsx)$/.test(p));
  const treatSrcPagesAsNextRoutes = isNextJs && hasSrcPages && !hasCanonicalPages;
  const pagesCandidates = E.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    if (isExcludedPrefix(p) || p.startsWith(".kilo/worktrees/")) return false;
    if (p.startsWith("pages/") && /\.(tsx|ts|js|jsx)$/.test(p)) {
      if (isNextSpecialPagesFile(p)) return false;
      return true;
    }
    if (treatSrcPagesAsNextRoutes && p.startsWith("src/pages/") && /\.(tsx|ts|js|jsx)$/.test(p)) {
      if (isNextSpecialPagesFile(p.replace("src/pages/", "pages/"))) return false;
      return true;
    }
    return false;
  }).sort();
  const appCandidates = E.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    if (isExcludedPrefix(p) || p.startsWith(".kilo/worktrees/")) return false;
    return APP_ROUTE_FILE.test(p);
  }).sort();
  // Build paired file->route records directly — no separate sorts
  const pagesPairs = pagesCandidates.map((f) => {
    const isSrc = f.startsWith("src/pages/");
    const canonical = isSrc ? f.replace("src/pages/", "pages/") : f;
    const { route } = routeFromPagesFile(canonical);
    return { file: f, route };
  });
  const appPairs = appCandidates.map((f) => ({ file: f, route: routeFromAppFile(f).route }));
  let allPairs = [...pagesPairs, ...appPairs].sort((a, b) => a.route.localeCompare(b.route) || a.file.localeCompare(b.file));
  evidence.routingKind = "Next.js filesystem routing";
  // Vite / React Router SPA: do not mislabel src/pages/* as Next.js filesystem routes.
  if (!isNextJs && !allPairs.length && (hasSrcPages || hasReactRouter)) {
    evidence.routingKind = hasReactRouter ? "React Router (Vite/SPA)" : "Vite/React page components";
    const routerEntry = ["src/App.tsx", "src/App.jsx", "src/routes.tsx", "src/router.tsx"].find((c) => namesSet.has(c));
    const spaPairs = [];
    if (routerEntry) {
      const appTxt = await safeReadSnippet(join(dir, routerEntry), 64000);
      const seenPaths = new Set();
      for (const m of appTxt.matchAll(/<Route\b[^>]*\bpath=["']([^"']+)["'][^;]*?(?:\/>|<\/Route>)/g)) {
        const routePath = m[1];
        if (!routePath || seenPaths.has(routePath)) continue;
        seenPaths.add(routePath);
        const compMatch = m[0].match(/element=\{\s*<([A-Z][A-Za-z0-9_]*)\b|Component=\{([A-Z][A-Za-z0-9_]*)\}/);
        const compName = compMatch ? (compMatch[1] || compMatch[2]) : null;
        const matchedFile = compName
          ? E.find((p) => p.startsWith("src/pages/") && new RegExp(`/${compName}\\.(tsx|ts|jsx|js)$`).test(p))
          : null;
        spaPairs.push({ route: routePath, file: matchedFile || routerEntry });
      }
    }
    if (spaPairs.length) {
      allPairs = spaPairs.sort((a, b) => a.route.localeCompare(b.route) || a.file.localeCompare(b.file));
    } else if (hasSrcPages) {
      allPairs = E.filter((p) => p.startsWith("src/pages/") && /\.(tsx|ts|jsx|js)$/.test(p) && !/\.test\./.test(p))
        .sort()
        .map((f) => ({ route: `(SPA page; see ${routerEntry || "router"})`, file: f }));
    }
  }
  evidence.routeFiles = allPairs.map((x) => x.file);
  evidence.routes = allPairs.map((x) => x.route);
  // Keep evidence._routePairs for deterministic ROUTES table without re-zipping
  evidence._routePairs = allPairs;

  // Protected routes heuristic: anything under pages/admin, src/pages/admin, app/admin
  evidence.auth.protectedRoutes = evidence.routeFiles.filter((p) => p.includes("/admin/") || p.startsWith("pages/admin/") || p.startsWith("src/pages/admin/") || p.includes("app/admin")).sort();

  // Middleware
  const middlewareCandidates = ["middleware.ts", "middleware.js", "src/middleware.ts", "src/middleware.js", "app/middleware.ts"];
  for (const m of middlewareCandidates) if (namesSet.has(m)) evidence.auth.middleware.push(m);
  if (!evidence.auth.middleware.length) {
    const fuzzy = allRelSorted.find((p) => p.endsWith("middleware.ts") || p.endsWith("middleware.js"));
    if (fuzzy && !fuzzy.includes("node_modules") && !fuzzy.includes(".next/")) evidence.auth.middleware.push(fuzzy);
  }
  evidence.auth.middleware = sortedUnique(evidence.auth.middleware);

  // Components / Hooks / Services — filtered so worktree copies excluded
  evidence.components = E.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.startsWith("src/components/") || p.startsWith("components/") || p.startsWith("app/components/")) && /\.(tsx|ts|jsx|js)$/.test(p);
  }).sort();
  evidence.hooks = E.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.includes("/hooks/") || p.startsWith("hooks/")) && /\.(ts|tsx|js)$/.test(p);
  }).sort();
  evidence.services = E.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.includes("/services/") || p.startsWith("services/") || p.includes("/lib/") && p.endsWith(".ts")) && /\.(ts|js)$/.test(p);
  }).sort();
  // refine services length later

  // Auth entry points / hooks / helpers (path-based + bounded content sniff)
  const authPathPatterns = [
    /auth/i, /supabase/i
  ];
  evidence.auth.entryPoints = E.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    const lower = p.toLowerCase();
    return (lower.includes("pages/auth") || lower.includes("pages/admin/auth") || lower === "src/pages/auth.tsx" || lower.endsWith("/auth.tsx") || lower.endsWith("/auth.ts")) && /\.(tsx|ts|js|jsx)$/.test(p);
  }).sort();
  // Ensure known sample-app patterns included
  for (const cand of ["src/hooks/useAuth.ts", "src/integrations/supabase/client.ts", "src/integrations/supabase/previewAuthStorage.ts"]) {
    if (namesSet.has(cand) && !evidence.auth.entryPoints.includes(cand)) evidence.auth.entryPoints.push(cand);
  }
  evidence.auth.entryPoints = sortedUnique(evidence.auth.entryPoints);

  evidence.auth.hooks = E.filter((p) => p.toLowerCase().includes("useauth") || p.toLowerCase().includes("auth-context") || p.toLowerCase().includes("authprovider")).sort();
  if (namesSet.has("src/hooks/useAuth.ts") && !evidence.auth.hooks.includes("src/hooks/useAuth.ts")) evidence.auth.hooks.unshift("src/hooks/useAuth.ts");
  evidence.auth.hooks = sortedUnique(evidence.auth.hooks);

  evidence.auth.providers = E.filter((p) => {
    const l = p.toLowerCase();
    if (!l.includes("supabase") || !/\.(ts|js)$/.test(p)) return false;
    const authNamed = /auth/.test(l);
    // Edge functions and shared helpers are auth evidence only when auth-named (not ai-provider, domain-provider).
    if (l.startsWith("supabase/functions/")) return authNamed;
    return authNamed || /(^|\/)client\.(ts|js)$/.test(l);
  }).sort();

  // Role defs / helpers: sniff limited files for role helpers
  // Check migration files for app_role, has_role (read snippets)
  if (evidence.supabase.migrationFiles.length) {
    // Read at most 3 migration file headers to find role hints deterministically (sorted, first 3)
    for (const mf of evidence.supabase.migrationFiles.slice(0, 3)) {
      const txt = await safeReadSnippet(join(dir, mf), 12000);
      if (txt.includes("app_role") || txt.includes("has_role") || txt.includes("user_roles")) {
        evidence.auth.roleDefs.push(`${mf} (app_role/has_role/user_roles)`);
      }
      if (txt.includes("CREATE POLICY") || txt.includes("ROW LEVEL SECURITY") || txt.includes("ENABLE ROW LEVEL SECURITY")) {
        evidence.auth.rlsHints.push(mf);
      }
      if (txt.includes("CREATE TABLE")) {
        // leave for db
      }
    }
    // Also check hooks file for role
    for (const hf of ["src/hooks/useAuth.ts", "src/lib/query-client.ts"]) {
      if (namesSet.has(hf)) {
        const txt = await safeReadSnippet(join(dir, hf), 6000);
        if (txt.includes("UserRole") || txt.includes("isAdmin") || txt.includes("has_role")) {
          if (!evidence.auth.helpers.includes(hf)) evidence.auth.helpers.push(hf);
        }
      }
    }
    // supabase client for helpers
    if (evidence.supabase.clientPath) {
      const txt = await safeReadSnippet(join(dir, evidence.supabase.clientPath), 6000);
      if (txt.includes("supabase") && (txt.includes("auth") || txt.includes("createClient"))) {
        if (!evidence.auth.providers.includes(evidence.supabase.clientPath)) evidence.auth.providers.push(evidence.supabase.clientPath);
      }
    }
  } else {
    // No migrations: try auth-related files
    if (namesSet.has("src/hooks/useAuth.ts")) evidence.auth.helpers.push("src/hooks/useAuth.ts");
  }
  evidence.auth.roleDefs = sortedUnique(evidence.auth.roleDefs);
  evidence.auth.rlsHints = sortedUnique(evidence.auth.rlsHints);
  evidence.auth.helpers = sortedUnique(evidence.auth.helpers);
  evidence.auth.providers = sortedUnique(evidence.auth.providers);

  evidence.api.supabaseFunctions = evidence.supabase.functions;
  evidence.api.apiRoutes = E.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.startsWith("pages/api/") || p.startsWith("src/pages/api/") || p.startsWith("app/api/") || p.startsWith("src/app/api/")) && /\.(ts|js|tsx)$/.test(p);
  }).sort();
  evidence.operations.workflows = E.filter((p) => p.startsWith(".github/workflows/")).sort();
  evidence.operations.dockerfiles = E.filter((p) => p === "Dockerfile" || p === "docker-compose.yml" || p === "docker-compose.yaml" || p.endsWith("/Dockerfile")).sort();

  // DB tables: extract from supabase types or migrations (bounded)
  if (evidence.supabase.typesPath && !isSensitiveRelPath(evidence.supabase.typesPath)) {
    const txt = await safeReadSnippet(join(dir, evidence.supabase.typesPath), 1_500_000);
    // Table/view names: `name: { Row: {` inside the generated Database type.
    const tableMatches = [...txt.matchAll(/"?(\w+)"?\s*:\s*\{\s*Row:/g)].map((m) => m[1]);
    evidence.db.tablesFromTypes = tableMatches.length > 0;
    if (tableMatches.length) {
      evidence.db.tables = sortedUnique(tableMatches.map((n) => n.trim()).filter(Boolean));
    }
  }
  if (!evidence.db.tables.length && evidence.supabase.migrationFiles.length) {
    const allTables = new Set();
    // Read up to 4 migration snippets (sorted) to extract tables
    for (const mf of evidence.supabase.migrationFiles.slice(0, 4)) {
      const txt = await safeReadSnippet(join(dir, mf), 16000);
      for (const m of txt.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?public"?\.)?"?(\w+)"?/gi)) {
        const name = m[1];
        if (name && !name.startsWith("$") && name.length < 64) allTables.add(name);
      }
      // Also capture CREATE TYPE app_role
      for (const m of txt.matchAll(/CREATE\s+TYPE\s+(?:public\.)?"?(\w+)"?\s+AS\s+ENUM/gi)) {
        allTables.add(`type:${m[1]}`);
      }
    }
    evidence.db.tables = [...allTables].sort();
  }

  // Types path already known
  if (evidence.supabase.typesPath) evidence.db.types.push(evidence.supabase.typesPath);
  // RLS files
  evidence.db.rlsFiles = sortedUnique(evidence.auth.rlsHints);

  // Services refinement: keep top 15 sorted
  evidence.services = sortedUnique(evidence.services).slice(0, 30);

  return evidence;
}

/* ---------- map builders (compact, deterministic) ---------- */
function buildProductMap(p, evidence, entryName) {
  const lines = [];
  lines.push("# Product Map");
  lines.push("");
  lines.push("<!-- Managed navigation index; update only meaningful paths. -->");
  lines.push("");
  // Stack + size header
  const stackStr = evidence.stacks.length ? evidence.stacks.join(" + ") : "unknown stack";
  lines.push(`> Stack: ${stackStr} | Files: ${p.files} (${p.size}) | Monorepo: ${p.monorepo ? "yes" : "no"}`);
  lines.push("");
  lines.push("Maps are navigation hints, not source-of-truth. Source/config/schema wins.");
  lines.push("");
  // Table
  lines.push("| Area | Path | Purpose |");
  lines.push("|---|---|---|");
  lines.push(`| Agent entry | ${entryName} | Always-loaded optimizer/project rules |`);
  // top dirs with counts (prefer verified dirs, ensure src always shown if it exists even if empty)
  const hasSrcDir = evidence.countsByDir["src"] !== undefined;
  if (evidence.topDirs.length) {
    for (const td of evidence.topDirs.slice(0, 6)) {
      const dirName = td.split("/")[0];
      const count = evidence.countsByDir[dirName] || evidence.countsByDir[dirName + "/"] || "?";
      if (["src", "app", "pages", "supabase", "components", "lib", "docs", "packages"].includes(dirName) || evidence.topDirs.indexOf(td) < 5) {
        lines.push(`| ${dirName}/ | ${dirName}/ | ${count} files |`);
      }
    }
  }
  if (hasSrcDir && !evidence.topDirs.some((t) => t.startsWith("src/"))) {
    lines.push(`| src/ | src/ | empty |`);
  }
  // Source dirs explicit
  const sourceDirs = ["src", "app", "pages", "components", "lib"].filter((n) => evidence.countsByDir[n] || evidence.countsByDir[n + "/"]);
  // Already covered partially; ensure src mentioned
  // Routes summary
  if (evidence.routeFiles.length) {
    const sample = capList(evidence.routeFiles, 6);
    lines.push(`| Routes | ${evidence.routeFiles.length} route files | e.g. ${sample.slice(0, 3).join(", ")} |`);
  }
  // Components
  if (evidence.components.length) {
    lines.push(`| Components | src/components/ (${evidence.components.length}) | ${capList(evidence.components, 3).join(", ")} |`);
  }
  // Hooks
  if (evidence.hooks.length) {
    const hookSample = capList(evidence.hooks, 3).join(", ");
    lines.push(`| Hooks | src/hooks/ (${evidence.hooks.length}) | ${hookSample} |`);
  }
  // Supabase
  if (evidence.supabase.migrationsDir) {
    lines.push(`| Database | ${evidence.supabase.migrationsDir}/ (${evidence.supabase.migrationFiles.length} migrations) | see DATABASE.md |`);
  }
  if (evidence.supabase.functions.length) {
    lines.push(`| Edge functions | supabase/functions/ (${evidence.supabase.functions.length}) | see API.md |`);
  }
  if (evidence.api.apiRoutes.length) {
    lines.push(`| API routes | ${evidence.api.apiRoutes.length} files | see API.md |`);
  }
  if (evidence.operations.workflows.length || evidence.operations.dockerfiles.length) {
    lines.push(`| Operations | .github/workflows/, Dockerfile | see OPERATIONS.md |`);
  }
  // Packages
  for (const pkg of p.packages) {
    lines.push(`| Package | ${pkg.path}/ | ${pkg.description || "Package/app area; inspect local README/package manifest"} |`);
  }
  lines.push("");
  // Detailed navigation sections (compact paths, not full copies)
  if (evidence.routeFiles.length) {
    lines.push("## Routes (verified)");
    lines.push("");
    const kind = evidence.routingKind || "Next.js filesystem routing";
    lines.push(`- Route entries: ${evidence.routeFiles.length} (${kind})`);
    const pairs = evidence._routePairs || evidence.routeFiles.map((f, i) => ({ file: f, route: evidence.routes[i] }));
    const toShow = pairs.slice(0, 12);
    for (const { file, route } of toShow) lines.push(`- \`${file}\` → \`${route}\``);
    if (pairs.length > 12) lines.push(`- … +${pairs.length - 12} more (see ROUTES.md for full list)`);
    lines.push("");
  }
  if (evidence.supabase.migrationsDir || evidence.supabase.clientPath) {
    lines.push("## Data & Auth (verified)");
    lines.push("");
    if (evidence.supabase.clientPath) lines.push(`- Supabase client: \`${evidence.supabase.clientPath}\``);
    if (evidence.supabase.typesPath) lines.push(`- DB types: \`${evidence.supabase.typesPath}\``);
    if (evidence.supabase.migrationsDir) lines.push(`- Migrations: \`${evidence.supabase.migrationsDir}/\` (${evidence.supabase.migrationFiles.length} files)`);
    if (evidence.supabase.functions.length) lines.push(`- Functions: \`${evidence.supabase.functions.length}\` in \`supabase/functions/\``);
    if (evidence.auth.hooks.length) lines.push(`- Auth hook: \`${evidence.auth.hooks[0]}\``);
    lines.push("");
  }
  lines.push("## Usage");
  lines.push("");
  lines.push("- Search the exact symbol/path before opening large files.");
  lines.push("- Source/config/schema wins over this map.");
  lines.push("");
  return lines.join("\n");
}

function buildDatabaseMap(evidence) {
  const lines = [];
  lines.push("# Database Map");
  lines.push("");
  lines.push("<!-- Managed navigation index; update only meaningful paths. -->");
  lines.push("");
  if (evidence.supabase.migrationsDir) {
    lines.push(`> Source: \`${evidence.supabase.migrationsDir}/\` (${evidence.supabase.migrationFiles.length} files)`);
    if (evidence.supabase.clientPath) lines[lines.length - 1] += ` | Client: \`${evidence.supabase.clientPath}\``;
    if (evidence.supabase.typesPath) lines[lines.length - 1] += ` | Types: \`${evidence.supabase.typesPath}\``;
    lines.push("");
  } else {
    lines.push("> No migrations directory detected; verify source for DB location.");
    lines.push("");
  }
  lines.push("Source/config/schema wins over this map. Never store secrets here.");
  lines.push("");
  if (evidence.supabase.migrationFiles.length) {
    lines.push("## Migrations (verified)");
    lines.push("");
    const toShow = evidence.supabase.migrationFiles.slice(0, 12);
    for (const mf of toShow) lines.push(`- \`${mf}\``);
    if (evidence.supabase.migrationFiles.length > 12) lines.push(`- … +${evidence.supabase.migrationFiles.length - 12} more`);
    lines.push("");
  }
  if (evidence.db.tables.length) {
    lines.push("## Tables / Types (bounded evidence sample — not full schema; verify in migrations/types)");
    lines.push("");
    const tables = capList(evidence.db.tables.filter((t) => !t.startsWith("type:")), 80);
    const types = evidence.db.tables.filter((t) => t.startsWith("type:"));
    if (tables.length) lines.push(`- ${evidence.db.tablesFromTypes ? "Tables/views (from types)" : "Tables (sample)"}: ${tables.join(", ")}`);
    if (types.length) lines.push(`- Types: ${types.map((t) => t.replace("type:", "")).join(", ")}`);
    lines.push(evidence.db.tablesFromTypes
      ? `- Extracted from \`${evidence.supabase.typesPath}\`; regenerate types after schema changes.`
      : `- Extracted from first ${Math.min(4, evidence.supabase.migrationFiles.length)} migration(s); inspect all \`${evidence.supabase.migrationsDir}/\` for completeness.`);
    lines.push("");
  } else if (evidence.supabase.migrationFiles.length) {
    lines.push("## Tables");
    lines.push("");
    lines.push("- Tables not extracted automatically; inspect migration SQL and `supabase/types.ts` for `Database` type.");
    lines.push("");
  }
  if (evidence.supabase.functions.length) {
    lines.push("## RPC / Edge functions");
    lines.push("");
    const toShow = evidence.supabase.functions.slice(0, 15);
    for (const f of toShow) lines.push(`- \`${f}\``);
    if (evidence.supabase.functions.length > 15) lines.push(`- … +${evidence.supabase.functions.length - 15} more`);
    lines.push("");
  }
  if (evidence.supabase.clientPath || evidence.supabase.typesPath || evidence.supabase.configPath) {
    lines.push("## Access");
    lines.push("");
    if (evidence.supabase.clientPath) lines.push(`- Client: \`${evidence.supabase.clientPath}\` (createClient)`);
    if (evidence.supabase.typesPath) lines.push(`- Types: \`${evidence.supabase.typesPath}\` (Database)`);
    if (evidence.supabase.configPath) lines.push(`- Config: \`${evidence.supabase.configPath}\` (project_id, functions)`);
    lines.push("");
  }
  if (evidence.db.rlsFiles.length) {
    lines.push("## RLS / Policies");
    lines.push("");
    for (const rf of capList(evidence.db.rlsFiles, 10)) lines.push(`- \`${rf}\` (CREATE POLICY / ENABLE ROW LEVEL SECURITY)`);
    lines.push('- Search: `grep -R "CREATE POLICY|has_role|ENABLE ROW LEVEL SECURITY" ' + (evidence.supabase.migrationsDir || "supabase/migrations") + '/`');
    lines.push("");
  } else if (evidence.supabase.migrationFiles.length) {
    lines.push("## RLS / Policies");
    lines.push("");
    lines.push('- Search migrations for RLS: `grep -R "CREATE POLICY|ENABLE ROW LEVEL SECURITY" ' + evidence.supabase.migrationsDir + '/`');
    lines.push("");
  }
  lines.push("## Verification");
  lines.push("");
  lines.push("- Source facts win over this map. Re-run `npx ai-coding-token-optimizer doctor` and `init` after schema changes.");
  lines.push("");
  return lines.join("\n");
}

function buildAuthMap(evidence) {
  const lines = [];
  lines.push("# Authentication & Authorization Map");
  lines.push("");
  lines.push("<!-- Managed navigation index; update only meaningful paths. -->");
  lines.push("");
  const hasMiddleware = evidence.auth.middleware.length ? evidence.auth.middleware.join(", ") : "none found";
  lines.push(`> Enforcement: ${evidence.auth.helpers.length ? evidence.auth.helpers.join(", ") : "client hooks"} + RLS | Middleware: ${hasMiddleware}`);
  lines.push("");
  lines.push("Never trust this map over middleware/server/data-layer behavior. Source wins.");
  lines.push("");
  // Entry points
  if (evidence.auth.entryPoints.length) {
    lines.push("## Entry points (verified)");
    lines.push("");
    for (const ep of capList(evidence.auth.entryPoints, 10)) lines.push(`- \`${ep}\``);
    lines.push("");
  } else if (evidence.routeFiles.some((p) => p.includes("auth"))) {
    lines.push("## Entry points");
    lines.push("");
    const authRoutes = evidence.routeFiles.filter((p) => p.toLowerCase().includes("auth"));
    for (const ar of capList(authRoutes, 10)) lines.push(`- \`${ar}\``);
    lines.push("");
  } else {
    lines.push("## Entry points");
    lines.push("");
    lines.push("- No auth entry file detected; verify `pages/auth*`, `src/hooks/useAuth*`, `supabase/functions/*auth*`.");
    lines.push("");
  }
  if (evidence.auth.hooks.length || evidence.auth.providers.length) {
    lines.push("## Hooks / Providers (verified)");
    lines.push("");
    for (const h of capList(sortedUnique([...evidence.auth.hooks, ...evidence.auth.providers]), 12)) lines.push(`- \`${h}\``);
    if (evidence.auth.helpers.length) {
      lines.push(`- Helpers: ${evidence.auth.helpers.map((h) => `\`${h}\``).join(", ")} (role cache / helpers)`);
    }
    lines.push("");
  }
  if (evidence.auth.protectedRoutes.length) {
    lines.push("## Protected routes (heuristic: admin/*, verify middleware/RLS)");
    lines.push("");
    const toShow = evidence.auth.protectedRoutes.slice(0, 15);
    for (const pr of toShow) lines.push(`- \`${pr}\` → requires auth (verify in middleware/server)`);
    if (evidence.auth.protectedRoutes.length > 15) lines.push(`- … +${evidence.auth.protectedRoutes.length - 15} more`);
    lines.push("");
  }
  if (evidence.auth.middleware.length) {
    lines.push("## Middleware (verified)");
    lines.push("");
    for (const mw of evidence.auth.middleware) lines.push(`- \`${mw}\``);
    lines.push("");
  } else {
    lines.push("## Middleware");
    lines.push("");
    lines.push("- No `middleware.ts` found at repo root / src. Verify client-side guards + RLS are authoritative.");
    lines.push("");
  }
  if (evidence.auth.roleDefs.length || evidence.auth.helpers.length) {
    lines.push("## Roles & Authorization helpers");
    lines.push("");
    for (const rd of evidence.auth.roleDefs) lines.push(`- \`${rd}\``);
    // Try to surface known helpers even if not in roleDefs
    if (!evidence.auth.roleDefs.length && evidence.supabase.migrationFiles.length) {
      lines.push("- Search: `grep -R \"app_role\\|has_role\\|user_roles\" supabase/migrations/`");
    }
    if (evidence.auth.helpers.length) lines.push(`- Helpers: ${evidence.auth.helpers.map((h) => `\`${h}\``).join(", ")} (isAdmin/isModerator, ROLE_CACHE_KEY)`);
    lines.push("- Enforcement: check RLS policies + server `has_role()` before trusting client hooks.");
    lines.push("");
  } else {
    lines.push("## Roles");
    lines.push("");
    lines.push("- No role definitions found via migrations/hooks; verify `supabase/migrations/*.sql` and `src/hooks/useAuth*`.");
    lines.push("");
  }
  if (evidence.db.rlsFiles.length || evidence.auth.rlsHints.length) {
    lines.push("## RLS / Migration locations");
    lines.push("");
    const hints = sortedUnique([...evidence.db.rlsFiles, ...evidence.auth.rlsHints]);
    for (const h of capList(hints, 10)) lines.push(`- \`${h}\``);
    lines.push("");
  }
  lines.push("## Server-side enforcement");
  lines.push("");
  lines.push("- Verify: RLS policies in migrations + `has_role()` function + edge function auth checks.");
  lines.push("- Client hook (`useAuth`) is not authoritative; server must enforce.");
  lines.push("");
  return lines.join("\n");
}

function buildRoutesMap(evidence) {
  const lines = [];
  lines.push("# Routes Map");
  lines.push("");
  lines.push("<!-- Managed navigation index; update only meaningful paths. -->");
  lines.push("");
  const kind = evidence.routingKind || "Next.js filesystem routing";
  lines.push(`> Route entries: ${evidence.routeFiles.length} (${kind})`);
  lines.push("");
  lines.push("Source wins over this map. Route → file mapping (verified by scan).");
  lines.push("");
  lines.push("| Route | File |");
  lines.push("|---|---|");
  // Use paired records directly — do not re-zip independent arrays
  const pairs = evidence._routePairs ? [...evidence._routePairs].sort((a, b) => a.route.localeCompare(b.route) || a.file.localeCompare(b.file)) : evidence.routeFiles.map((f, i) => ({ file: f, route: evidence.routes[i] || "/" })).sort((a, b) => a.route.localeCompare(b.route));
  const toShow = pairs.slice(0, 40);
  for (const { route, file } of toShow) lines.push(`| \`${route}\` | \`${file}\` |`);
  if (pairs.length > 40) lines.push(`| … +${pairs.length - 40} more | (truncated) |`);
  lines.push("");
  if (kind.startsWith("Next.js")) {
    lines.push("- Dynamic: `[id]` → `:id`, `[...slug]` → `*`. Special files `_app/_document/_error/404/500` excluded from routes.");
    lines.push("");
  }
  if (evidence.auth.protectedRoutes.length) {
    lines.push("## Protected");
    lines.push("");
    lines.push(`- Admin/protected: ${evidence.auth.protectedRoutes.length} files (see AUTH.md)`);
    lines.push("");
  }
  return lines.join("\n");
}

function buildApiMap(evidence) {
  const lines = [];
  lines.push("# API Map");
  lines.push("");
  lines.push("<!-- Managed navigation index; update only meaningful paths. -->");
  lines.push("");
  const total = evidence.api.supabaseFunctions.length + evidence.api.apiRoutes.length;
  lines.push(`> Endpoints: ${total} (${evidence.api.supabaseFunctions.length} Supabase functions + ${evidence.api.apiRoutes.length} API routes)`);
  lines.push("");
  lines.push("Source/config wins over this map.");
  lines.push("");
  if (evidence.api.supabaseFunctions.length) {
    lines.push("## Supabase Edge Functions (verified: supabase/functions/*/index.ts)");
    lines.push("");
    for (const f of capList(evidence.api.supabaseFunctions, 25)) lines.push(`- \`${f}\``);
    lines.push("");
    if (evidence.supabase.configPath) lines.push(`Config: \`${evidence.supabase.configPath}\` defines function names/jwt.`);
    lines.push("");
  }
  if (evidence.api.apiRoutes.length) {
    lines.push("## API Routes (Next.js)");
    lines.push("");
    for (const ar of capList(evidence.api.apiRoutes, 20)) lines.push(`- \`${ar}\``);
    lines.push("");
  }
  if (!evidence.api.supabaseFunctions.length && !evidence.api.apiRoutes.length) {
    lines.push("No API routes or Supabase functions detected.");
    lines.push("");
  }
  return lines.join("\n");
}

/** Upsert managed file: create if missing, update if pristine, skip if user-edited */
async function upsertManagedFile(absPath, newContent, created, createdState) {
  const rel = relative(target, absPath).replaceAll(sep, "/");
  if (!existsSync(absPath)) {
    if (!dryRun) {
      await mkdir(resolve(absPath, ".."), { recursive: true });
      await writeFile(absPath, newContent, "utf8");
    }
    created.add(rel);
    createdState[rel] = { sha256: sha256(newContent) };
    log(`Created ${rel}`);
    return true;
  }
  const current = await readFile(absPath, "utf8");
  if (current === newContent) {
    // Already up to date; ensure tracked
    if (!created.has(rel)) {
      created.add(rel);
      createdState[rel] = { sha256: sha256(newContent) };
    }
    return false;
  }
  const stored = createdState[rel]?.sha256;
  const currentHash = sha256(current);
  // If we have a stored hash and file matches it, it's pristine -> safe to update
  if (stored && currentHash === stored) {
    if (!dryRun) await writeFile(absPath, newContent, "utf8");
    createdState[rel] = { sha256: sha256(newContent) };
    if (!created.has(rel)) created.add(rel);
    log(`Updated ${rel}`);
    return true;
  }
  // If file is not yet tracked but content is generic placeholder (v2.1), allow upgrade once
  // Detect generic placeholders to avoid blocking v2.1 -> v2.2 migration
  const isGenericPlaceholder =
    current.includes("Document auth flow, protected routes") ||
    current.includes("Document tables, schema/migrations") ||
    current.includes("Document build/test/CI") ||
    (current.includes("# Product Map") && current.includes("Application source area; verify actual contents") && !current.includes("Stack:"));
  if (!stored && isGenericPlaceholder) {
    if (!dryRun) await writeFile(absPath, newContent, "utf8");
    created.add(rel);
    createdState[rel] = { sha256: sha256(newContent) };
    log(`Updated ${rel} (migrated from generic)`);
    return true;
  }
  // Also handle untracked but new file that should be managed: if no stored and file not in managed, treat as user file -> skip
  if (!stored) {
    log(`Skipped ${rel} (user file, not managed)`);
    return false;
  }
  // User-edited: preserve
  log(`Preserved user-edited file: ${rel}`);
  return false;
}

/** Entry block, sized to the project. Every line here is re-sent on every agent turn, so keep it short. */
function buildEntryBlock(p, options, evidence) {
  const large = p.size === "large" || p.monorepo;
  const lines = [
    markerStart,
    "# AI Coding Token Optimizer",
    "Every turn re-sends the whole conversation, so fewer turns and less tool output save the most.",
    "Search first; read only what the task needs. Batch independent reads and searches into one step.",
    "For a large file, locate the symbol, then read one generous range (200-400 lines) instead of many small slices. Never re-read content already in context.",
    "Do not run package installs, a full build or a dev server unless the user asks; if a check fails because something is missing, stop and report it.",
    "Run the narrowest check (typecheck/lint/tests for changed files); pipe or filter long output."
  ];
  if (p.size !== "small" || p.monorepo) {
    lines.push("If the task does not name files, start from docs/map/PRODUCT.md. Maps are hints; source/config/schema wins.");
  }
  if (large) {
    const areas = ["DATABASE", "AUTH", "ROUTES", "API", "OPERATIONS"].filter((n) => evidence?.mapsPlanned?.includes(n));
    if (areas.length) lines.push(`Area maps: docs/map/{${areas.join(",")}}.md - open only the one the task touches.`);
  }
  if (options.rules) {
    lines.push(`On-demand rules (open only when the trigger applies): ${RULES_DIR}/ - large files, noisy output, rereads, long tasks.`);
    lines.push(`UI/form verification: run ${BROWSER_CHECK_DEST} per ${RULES_DIR}/browser-check.md (<=10 lines; interactive browser tools off by default).`);
  }
  if (options.speed) lines.push(`Large task with independent parts: read ${RULES_DIR}/parallel-worktrees.md before starting.`);
  lines.push(markerEnd);
  return lines.join("\n");
}

async function init() {
  await assertTargetDirectory(target);
  const p = await profile(target);
  log(`profile: files=${p.files} size=${p.size} monorepo=${p.monorepo}`);

  const manifestPath = join(target, ".ai-coding-token-optimizer.json");
  const previous = await readManifest(manifestPath);
  const allFiles = await walk(target);
  // Files this tool installed (and the user has not edited) are not project evidence.
  const ownFiles = await pristineOwnedFiles(target, previous);
  const allRelSorted = relSort(allFiles, target).filter((rel) => !ownFiles.has(rel) && !isExcludedPrefix(rel));
  const namesSet = new Set(allRelSorted);
  const evidence = await scanEvidence(target, allRelSorted, namesSet);

  const created = new Set(previous?.managed || []);
  const createdState = { ...(previous?.createdState || {}) };
  const modifiedEntries = new Set(previous?.modifiedEntries || []);
  const existingAgents = existsSync(join(target, "AGENTS.md"));
  const existingClaude = existsSync(join(target, "CLAUDE.md"));
  const existingGemini = existsSync(join(target, "GEMINI.md"));

  // Which area maps this run generates (also listed in the entry block for large projects).
  const isLarge = p.size === "large" || p.monorepo;
  const shouldHaveDb = Boolean(evidence.supabase.migrationsDir || evidence.db.tables.length || evidence.supabase.clientPath || evidence.supabase.functions.length);
  const shouldHaveAuth = Boolean(evidence.auth.hooks.length || evidence.auth.entryPoints.length || evidence.auth.protectedRoutes.length || evidence.auth.roleDefs.length || evidence.auth.providers.length) || Boolean(p.auth);
  const shouldHaveOps = Boolean(evidence.operations.workflows.length || evidence.operations.dockerfiles.length || p.operations);
  const apiTotal = evidence.api.supabaseFunctions.length + evidence.api.apiRoutes.length;
  const shouldHaveRoutes = isLarge && evidence.routeFiles.length >= 10;
  const shouldHaveApi = isLarge && apiTotal >= 5;
  evidence.mapsPlanned = [
    ...(shouldHaveDb ? ["DATABASE"] : []),
    ...(shouldHaveAuth ? ["AUTH"] : []),
    ...(shouldHaveRoutes ? ["ROUTES"] : []),
    ...(shouldHaveApi ? ["API"] : []),
    ...(shouldHaveOps ? ["OPERATIONS"] : [])
  ];

  // Opt-in options persist across re-runs so the entry block does not flip when a flag is omitted later.
  const options = {
    speed: withSpeed || Boolean(previous?.options?.speed),
    rules: withRules || Boolean(previous?.options?.rules),
    kiloPlugin: withKiloPlugin || Boolean(previous?.options?.kiloPlugin),
    ignore: withIgnore || Boolean(previous?.options?.ignore),
    opencodePlugin: withOpencodePlugin || Boolean(previous?.options?.opencodePlugin),
    claudeHooks: withClaudeHooks || Boolean(previous?.options?.claudeHooks)
  };
  const fullBlock = buildEntryBlock(p, options, evidence);
  // A pointer always names the file that actually received the full block, never a file that may not exist.
  // It carries the host's native import, so Claude Code (CLAUDE.md) and Gemini CLI (GEMINI.md) load the
  // canonical rules once instead of a copy.
  const pointerBlockTo = (canonical, rel) => [
    markerStart,
    "# AI Coding Token Optimizer",
    `See ${canonical} for the canonical optimizer rules.`,
    importLineFor(rel, canonical),
    markerEnd
  ].join("\n");

  // An entry file the installer created itself is tracked in `created` (hash-managed), not `modifiedEntries`.
  const installerCreated = (rel) => created.has(rel) && !modifiedEntries.has(rel);
  const applyEntry = (rel, block) =>
    installerCreated(rel)
      ? refreshCreatedEntry(join(target, rel), block, createdState)
      : modifyEntry(join(target, rel), block, modifiedEntries);
  const isCompactAgentsPointer = async (rel) => {
    try {
      const txt = (await readFile(join(target, rel), "utf8")).trim();
      return txt.length > 0 && txt.length <= 120 && !txt.includes("\n") && txt.includes("AGENTS.md") && !txt.includes(markerStart);
    } catch {
      return false;
    }
  };
  // A file that already imports the canonical entry needs no pointer; drop a pointer block we added earlier.
  const applyPointer = async (rel, canonical) => {
    const path = join(target, rel);
    const current = await readFile(path, "utf8");
    if (hasImportOf(removeMarkedBlock(current).content, canonical)) {
      const cleaned = removeMarkedBlock(current);
      if (cleaned.changed) {
        if (!dryRun) await writeFile(path, cleaned.content, "utf8");
        log(`Removed redundant pointer from ${rel} (it already imports ${canonical}).`);
      }
      return;
    }
    await applyEntry(rel, pointerBlockTo(canonical, rel));
  };
  // One-line native import stub, no markers: the cheapest way for the host to load AGENTS.md.
  const createImport = async (rel, canonical) => {
    const line = importLineFor(rel, canonical);
    if (await writeIfMissing(join(target, rel), line + "\n", created, createdState)) {
      createdState[rel].importLine = line;
      log(`Created ${rel} (imports ${canonical}).`);
    }
  };
  if (existingAgents) {
    await applyEntry("AGENTS.md", fullBlock);
    if (existingClaude) await applyPointer("CLAUDE.md", "AGENTS.md");
    if (existingGemini) {
      if (await isCompactAgentsPointer("GEMINI.md")) {
        log("Preserved compact GEMINI.md pointer to AGENTS.md.");
      } else {
        await applyPointer("GEMINI.md", "AGENTS.md");
      }
    }
  } else if (existingClaude) {
    await applyEntry("CLAUDE.md", fullBlock);
    if (existingGemini) await applyPointer("GEMINI.md", "CLAUDE.md");
  } else if (existingGemini) {
    await applyEntry("GEMINI.md", fullBlock);
  } else {
    await writeIfMissing(join(target, "AGENTS.md"), fullBlock + "\n", created, createdState);
  }
  // AGENTS.md is the canonical entry (Kilo, OpenCode, Codex read it). Claude Code and Gemini CLI read their
  // own files, so give them a one-line import. Legacy CLAUDE/GEMINI-only layouts keep their choice.
  if (existingAgents || (!existingClaude && !existingGemini)) {
    if (!existingClaude) await createImport("CLAUDE.md", "AGENTS.md");
    if (!existingGemini) await createImport("GEMINI.md", "AGENTS.md");
  }
  const ruleNames = [...(options.rules ? RUNTIME_RULES : []), ...(options.speed ? SPEED_RULES : [])];
  for (const name of ruleNames) {
    const ruleText = await readFile(join(PACKAGE_ROOT, "rules", "optional", name), "utf8");
    await upsertManagedFile(join(target, ...RULES_DIR.split("/"), name), ruleText, created, createdState);
  }
  if (options.rules) {
    const helperText = await readFile(join(PACKAGE_ROOT, ...BROWSER_CHECK_SRC), "utf8");
    await upsertManagedFile(join(target, ...BROWSER_CHECK_DEST.split("/")), helperText, created, createdState);
  }
  if (options.kiloPlugin) {
    // The plugin shares its command policy and compaction with the OpenCode 2.x plugin; those files go
    // to .kilo/ai-coding-token-optimizer/ (outside .kilo/plugin/, where Kilo loads every export as a plugin).
    const pluginText = (await readFile(join(PACKAGE_ROOT, ...KILO_PLUGIN_SRC), "utf8")).replace('"../opencode-v2/core.js"', '"../ai-coding-token-optimizer/core.js"');
    await upsertManagedFile(join(target, ...KILO_PLUGIN_DEST.split("/")), pluginText, created, createdState);
    for (const f of RUNTIME_SHARED) {
      await upsertManagedFile(join(target, ".kilo", "ai-coding-token-optimizer", f), await readFile(join(PACKAGE_ROOT, "plugins", "opencode-v2", f), "utf8"), created, createdState);
    }
    await upsertManagedFile(join(target, ".kilo", "ai-coding-token-optimizer", "package.json"), RUNTIME_PACKAGE_JSON, created, createdState);
    // Keep the plugin activity log out of git status.
    const kiloGitignorePath = join(target, ".kilo", ".gitignore");
    const logEntry = "token-optimizer-log.jsonl";
    if (existsSync(kiloGitignorePath)) {
      const currentGi = await readFile(kiloGitignorePath, "utf8");
      const hasEntry = currentGi.split(/\r?\n/).some((l) => l.trim() === logEntry);
      if (!hasEntry) {
        if (!dryRun) {
          const nextGi = currentGi.replace(/\s*$/, "") + "\n" + logEntry + "\n";
          await writeFile(kiloGitignorePath, nextGi, "utf8");
        }
        log("Updated .kilo/.gitignore with token-optimizer-log.jsonl");
      }
    } else {
      await upsertManagedFile(kiloGitignorePath, logEntry + "\n", created, createdState);
    }
  } else if (existsSync(join(target, ".kilo")) || existsSync(join(target, ".kilocodeignore")) || existsSync(join(target, ".kilocode"))) {
    log("hint: Kilo Code detected. Add --with-kilo-plugin to block installs/dev servers and compact noisy command output.");
  }
  const runtimeSrc = (f) => readFile(join(PACKAGE_ROOT, "plugins", "opencode-v2", f), "utf8");
  if (options.opencodePlugin) {
    for (const f of ["server.js", ...RUNTIME_SHARED]) {
      await upsertManagedFile(join(target, ...OPENCODE_PLUGIN_DEST.split("/"), f), await runtimeSrc(f), created, createdState);
    }
    await upsertManagedFile(join(target, ...OPENCODE_PLUGIN_DEST.split("/"), "package.json"), RUNTIME_PACKAGE_JSON, created, createdState);
  } else if (existsSync(join(target, ".opencode")) || existsSync(join(target, "opencode.json"))) {
    log("hint: OpenCode detected. Add --with-opencode-plugin (OpenCode 2.x) to block installs and compact noisy output.");
  }
  if (options.claudeHooks) {
    const hooksText = (await readFile(join(PACKAGE_ROOT, "plugins", "claude-code", "hooks.mjs"), "utf8")).replace('"../opencode-v2/core.js"', '"./core.js"');
    await upsertManagedFile(join(target, ...CLAUDE_HOOKS_DEST.split("/"), "hooks.mjs"), hooksText, created, createdState);
    for (const f of RUNTIME_SHARED) await upsertManagedFile(join(target, ...CLAUDE_HOOKS_DEST.split("/"), f), await runtimeSrc(f), created, createdState);
    await upsertManagedFile(join(target, ...CLAUDE_HOOKS_DEST.split("/"), "package.json"), RUNTIME_PACKAGE_JSON, created, createdState);
    await mergeClaudeSettings(target, true);
  } else if (existsSync(join(target, ".claude")) || existsSync(join(target, "CLAUDE.md"))) {
    log("hint: Claude Code detected. Add --with-claude-hooks to block installs and compact noisy Bash output.");
  }
  if (options.ignore) {
    const NEVER_IGNORE_RE = /(^|\/)(supabase\/migrations|supabase\/functions|src\/types|src\/integrations\/supabase\/types\.ts|prisma|drizzle)(\/|$)/i;
    const baseEntries = [
      "# Managed by ai-coding-token-optimizer (never ignores supabase/migrations, supabase/functions, or src/types)",
      "dist/",
      "build/",
      ".next/",
      "coverage/",
      "*.log",
      "package-lock.json",
      "bun.lock",
      "bun.lockb",
      "yarn.lock",
      "pnpm-lock.yaml",
      "deno.lock"
    ];
    const stats = await measureStatic(target);
    for (const c of stats.ignoreCandidates || []) {
      if (c.dir && !NEVER_IGNORE_RE.test(c.dir) && !baseEntries.includes(c.dir)) {
        baseEntries.push(c.dir);
      }
    }
    const ignoreContent = baseEntries.join("\n") + "\n";
    await upsertManagedFile(join(target, ".kilocodeignore"), ignoreContent, created, createdState);
  }
  const entryName = existsSync(join(target, "AGENTS.md")) ? "AGENTS.md" : existsSync(join(target, "CLAUDE.md")) ? "CLAUDE.md" : "GEMINI.md";

  // PRODUCT.md: always for medium/large/monorepo; also if no existing product but we have evidence for large, still generate
  const productMapPath = join(target, "docs", "map", "PRODUCT.md");
  if (p.size !== "small" || p.monorepo) {
    const productContent = buildProductMap(p, evidence, entryName);
    await upsertManagedFile(productMapPath, productContent, created, createdState);
  }

  // Monorepo package maps (preserve v2.1 behavior)
  if (p.monorepo && p.packages.length) {
    for (const pkg of p.packages) {
      const safeName = pkg.path.split("/").pop().replace(/[^A-Za-z0-9._-]/g, "-");
      const packageMap = join(target, "docs", "map", "packages", `${safeName}.md`);
      const text = [
        `# ${pkg.name}`,
        "",
        `Path: \`${pkg.path}/\``,
        pkg.description ? `Purpose: ${pkg.description}` : "Purpose: inspect the package manifest/README and verify responsibilities.",
        "",
        "Use this as a navigation index; inspect actual source before changes.",
        ""
      ].join("\n");
      // Keep writeIfMissing for package maps to avoid overwriting user edits (they are simple)
      if (!existsSync(packageMap)) {
        await writeIfMissing(packageMap, text, created, createdState);
      }
    }
  }

  // Domain maps: evidence-based, not just has() boolean
  // DATABASE.md if we have migrations or tables or supabase client
  if (shouldHaveDb) {
    const dbContent = buildDatabaseMap(evidence);
    await upsertManagedFile(join(target, "docs", "map", "DATABASE.md"), dbContent, created, createdState);
  }
  // AUTH.md if we have auth hooks, entry points, protected routes, or role defs
  if (shouldHaveAuth) {
    const authContent = buildAuthMap(evidence);
    await upsertManagedFile(join(target, "docs", "map", "AUTH.md"), authContent, created, createdState);
  }
  // OPERATIONS.md if workflows/docker or large with vercel etc.
  if (shouldHaveOps) {
    // Build a compact operations map (reuse previous placeholder if no detail, but now with evidence)
    let opsContent;
    if (evidence.operations.workflows.length || evidence.operations.dockerfiles.length) {
      const opsLines = ["# Operations Map", "", "<!-- Managed navigation index; update only meaningful paths. -->", ""];
      opsLines.push("> Verify workflows/config in source before acting.");
      opsLines.push("");
      if (evidence.operations.workflows.length) {
        opsLines.push("## Workflows (verified)");
        opsLines.push("");
        for (const wf of capList(evidence.operations.workflows, 15)) opsLines.push(`- \`${wf}\``);
        opsLines.push("");
      }
      if (evidence.operations.dockerfiles.length) {
        opsLines.push("## Containers");
        opsLines.push("");
        for (const df of evidence.operations.dockerfiles) opsLines.push(`- \`${df}\``);
        opsLines.push("");
      }
      if (existsSync(join(target, "vercel.json"))) opsLines.push("- `vercel.json` (Vercel deploy)");
      if (existsSync(join(target, "netlify.toml"))) opsLines.push("- `netlify.toml` (Netlify)");
      if (existsSync(join(target, "Dockerfile"))) opsLines.push("- `Dockerfile`");
      opsLines.push("");
      opsLines.push("Source/config wins. Do not store secrets here.");
      opsLines.push("");
      opsContent = opsLines.join("\n");
    } else {
      opsContent = "# Operations Map\n\nDocument build/test/CI/deploy/recovery procedures and config names only. Do not store secrets or private connection strings.\n";
    }
    await upsertManagedFile(join(target, "docs", "map", "OPERATIONS.md"), opsContent, created, createdState);
  }
  if (p.content) {
    const contentContent = "# Content Map\n\nDocument content sources, templates, CMS/publishing locations, and ownership only when useful to repeated discovery.\n";
    await upsertManagedFile(join(target, "docs", "map", "CONTENT.md"), contentContent, created, createdState);
  }

  // New for large: ROUTES.md and API.md when meaningful
  if (shouldHaveRoutes) {
    const routesContent = buildRoutesMap(evidence);
    await upsertManagedFile(join(target, "docs", "map", "ROUTES.md"), routesContent, created, createdState);
  }
  if (shouldHaveApi) {
    const apiContent = buildApiMap(evidence);
    await upsertManagedFile(join(target, "docs", "map", "API.md"), apiContent, created, createdState);
  }

  const mergedManaged = [...created].filter((value, index, arr) => arr.indexOf(value) === index).sort();
  const manifest = {
    version: VERSION,
    managed: mergedManaged,
    createdState,
    modifiedEntries: [...modifiedEntries].sort(),
    entry: entryName,
    options,
    profile: p,
    evidence: {
      stacks: evidence.stacks,
      countsByDir: evidence.countsByDir,
      migrationsDir: evidence.supabase.migrationsDir,
      supabaseFunctions: evidence.api.supabaseFunctions.length,
      apiRoutes: evidence.api.apiRoutes.length,
      routes: evidence.routeFiles.length
    }
  };
  if (!dryRun) {
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }
  if (dryRun) {
    log("dry-run: no files changed");
    return;
  }
  log(`installed: managed=${mergedManaged.length}`);
  const entrySize = (await stat(join(target, entryName))).size;
  if (entrySize > 8192) log(`warning: ${entryName} is ${entrySize} bytes; run the agent workflow to slim the existing entry point.`);
}

async function doctor() {
  await assertTargetDirectory(target);
  const manifestPath = join(target, ".ai-coding-token-optimizer.json");
  const m = await readManifest(manifestPath);
  if (!m) {
    log("status=not-installed");
    return;
  }
  const missing = (m.managed || []).filter((x) => safeManifestPath(x) && !existsSync(join(target, x)));
  const unsafe = (m.managed || []).filter((x) => !safeManifestPath(x));
  const entryPath = m.entry ? join(target, m.entry) : null;
  const entryExists = Boolean(entryPath && existsSync(entryPath));
  const entryBytes = entryExists ? (await stat(entryPath)).size : 0;
  const profileNow = await profile(target);
  const staleProfile = JSON.stringify(profileNow) !== JSON.stringify(m.profile);
  const status = unsafe.length || missing.length || !entryExists ? "drifted" : "installed";
  log(`status=${status}`);
  log(`managed_files=${(m.managed || []).length} missing=${missing.length} unsafe=${unsafe.length}`);
  log(`entry_bytes=${entryBytes} profile_drift=${staleProfile}`);
  if (missing.length) missing.forEach((x) => log(`missing=${x}`));
  if (unsafe.length) unsafe.forEach((x) => log(`unsafe_manifest_path=${x}`));
  log(`options=${JSON.stringify(m.options || {})}`);
  if (m.options?.kiloPlugin) log(`kilo_plugin=${existsSync(join(target, ...KILO_PLUGIN_DEST.split("/"))) ? "present" : "missing"}`);
  if (entryBytes > 8192) log("action=consider entry-point slimming");
  if (staleProfile) log("action=consider re-running init");
  // A tracked entry file is restored to its committed version by `git checkout .` / `git stash`.
  if (m.entry && existsSync(join(target, ".git"))) {
    try {
      execFileSync("git", ["ls-files", "--error-unmatch", "--", m.entry], { cwd: target, stdio: "ignore" });
      execFileSync("git", ["diff", "--quiet", "--", m.entry], { cwd: target, stdio: "ignore" });
    } catch (e) {
      if (e?.status === 1 && !e.message?.includes("error-unmatch")) {
        log(`warning=${m.entry} is tracked by git and differs from the committed version; \`git checkout .\` will bring back the old rules. Commit it, or untrack it with \`git rm --cached ${m.entry}\`.`);
      }
    }
  }
}

async function uninstallCreatedFile(rel, state) {
  if (!safeManifestPath(rel)) {
    log(`skipped unsafe path: ${rel}`);
    return;
  }
  const path = join(target, rel);
  if (!existsSync(path)) return;
  const originalHash = state?.sha256;
  if (originalHash) {
    const current = await readFile(path, "utf8");
    if (sha256(current) === originalHash) {
      await rm(path, { force: true });
      return;
    }
    const cleaned = removeMarkedBlock(current);
    const unimported = state.importLine ? removeExactLine(current, state.importLine) : { changed: false };
    if (cleaned.changed) {
      await writeFile(path, cleaned.content, "utf8");
      log(`preserved user edits in ${rel}; removed only optimizer block.`);
    } else if (unimported.changed) {
      await writeFile(path, unimported.content, "utf8");
      log(`preserved user edits in ${rel}; removed only the optimizer import line.`);
    } else {
      log(`preserved user-edited file: ${rel}`);
    }
    return;
  }
  log(`preserved unmanaged/legacy file: ${rel}`);
}
/**
 * Adds (add=true) or removes (add=false) this tool's Bash PreToolUse/PostToolUse hooks in
 * .claude/settings.json, leaving every other setting and hook untouched.
 */
async function mergeClaudeSettings(dir, add) {
  const path = join(dir, ".claude", "settings.json");
  let cfg = {};
  if (existsSync(path)) {
    try {
      cfg = JSON.parse(await readFile(path, "utf8"));
    } catch {
      log("skipped .claude/settings.json: not valid JSON; add the hooks by hand (see plugins/claude-code/settings.example.json)");
      return;
    }
  } else if (!add) return;
  const before = JSON.stringify(cfg);
  cfg.hooks = cfg.hooks && typeof cfg.hooks === "object" ? cfg.hooks : {};
  for (const event of ["PreToolUse", "PostToolUse"]) {
    const list = Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : [];
    // Drop our previous entries first, so re-running stays idempotent.
    const cleaned = list
      .map((m) => ({ ...m, hooks: (m.hooks || []).filter((h) => !String(h.command || "").includes(CLAUDE_HOOK_MARK)) }))
      .filter((m) => m.hooks.length);
    if (add) cleaned.push({ matcher: "Bash", hooks: [{ type: "command", command: CLAUDE_HOOK_COMMAND, timeout: 10 }] });
    if (cleaned.length) cfg.hooks[event] = cleaned;
    else delete cfg.hooks[event];
  }
  if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
  if (JSON.stringify(cfg) === before) return;
  if (!dryRun) {
    await mkdir(join(dir, ".claude"), { recursive: true });
    await writeFile(path, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  }
  log(`${add ? "Added" : "Removed"} ai-coding-token-optimizer hooks in .claude/settings.json`);
}

async function uninstall() {
  await assertTargetDirectory(target);
  const manifestPath = join(target, ".ai-coding-token-optimizer.json");
  const m = await readManifest(manifestPath);
  if (!m) {
    log("status=not-installed");
    return;
  }
  if (!yes) {
    log("Refusing to uninstall without --yes");
    process.exitCode = 2;
    return;
  }
  if (dryRun) {
    log("dry-run: no files changed");
    return;
  }
  for (const rel of m.managed || []) {
    await uninstallCreatedFile(rel, m.createdState?.[rel]);
  }
  if (m.options?.claudeHooks) await mergeClaudeSettings(target, false);
  for (const rel of m.modifiedEntries || (m.modifiedEntry ? [m.modifiedEntry] : [])) {
    if (!safeManifestPath(rel)) {
      log(`skipped unsafe entry path: ${rel}`);
      continue;
    }
    const path = join(target, rel);
    if (!existsSync(path)) continue;
    const current = await readFile(path, "utf8");
    const cleaned = removeMarkedBlock(current);
    if (cleaned.changed) await writeFile(path, cleaned.content, "utf8");
  }
  // Remove directories the uninstall left empty (deepest first); rmdir refuses non-empty ones, so user files are safe.
  const emptyCandidates = new Set();
  for (const rel of m.managed || []) {
    if (!safeManifestPath(rel)) continue;
    const parts = rel.replaceAll("\\", "/").split("/").slice(0, -1);
    while (parts.length) {
      emptyCandidates.add(parts.join("/"));
      parts.pop();
    }
  }
  // Agent-owned folders are never removed, even when empty (Kilo/OpenCode keep config and state there).
  for (const keep of [".kilo", ".kilocode", ".opencode", ".claude"]) emptyCandidates.delete(keep);
  for (const rel of [...emptyCandidates].sort((x, y) => y.split("/").length - x.split("/").length)) {
    try {
      await rmdir(join(target, rel));
    } catch {}
  }
  await rm(manifestPath, { force: true });
  log("uninstalled: removed only installer-managed files/blocks");
}
/* ---------- measure ---------- */
const TEXT_EXT = /\.(md|mdx|txt|js|jsx|mjs|cjs|ts|tsx|json|py|php|rb|go|rs|java|kt|cs|c|h|cpp|hpp|swift|vue|svelte|astro|html|css|scss|sass|less|liquid|twig|sql|sh|ya?ml|toml|graphql|prisma)$/i;
const LOCK_FILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "composer.lock", "Cargo.lock", "poetry.lock", "bun.lock", "bun.lockb", "deno.lock"]);
// Rough estimate only: ~4 bytes per token for code/English. Real tokenizers differ by model.
function estTokens(bytes) {
  return Math.round(bytes / 4);
}
async function measureStatic(dir) {
  const files = await walk(dir);
  const m = await readManifest(join(dir, ".ai-coding-token-optimizer.json")).catch(() => null);
  const entries = [];
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const path = join(dir, name);
    if (existsSync(path)) entries.push({ file: name, bytes: (await stat(path)).size });
  }
  let sourceBytes = 0;
  let sourceFiles = 0;
  let mapBytes = 0;
  let mapFiles = 0;
  const large = [];
  for (const abs of files) {
    const rel = relative(dir, abs).replaceAll(sep, "/");
    const base = rel.split("/").pop();
    if (isExcludedPrefix(rel) || isSensitiveRelPath(rel) || LOCK_FILES.has(base) || !TEXT_EXT.test(base)) continue;
    let info;
    try {
      info = await stat(abs);
    } catch {
      continue;
    }
    if (info.size > 2 * 1024 * 1024) continue; // generated/minified blobs are not agent reading material
    if (rel.startsWith("docs/map/")) {
      mapBytes += info.size;
      mapFiles++;
      continue;
    }
    sourceBytes += info.size;
    sourceFiles++;
    if (info.size >= 6000) {
      const lines = (await readFile(abs, "utf8")).split("\n").length;
      if (lines > 250) large.push({ file: rel, lines, bytes: info.size });
    }
  }
  large.sort((a, b) => b.bytes - a.bytes);
  // Ignore candidates: top-level folders whose large files are dumps/fingerprints/logs, not source.
  const dumpRe = /\.(sql|txt|log|csv|tsv|dump|bak|jsonl)$/i;
  const byTop = new Map();
  // Schema sources are not dumps: migrations, seeds and ORM/database folders stay readable.
  // Non-SQL dumps under docs/ (e.g. docs/migration/fingerprints/*.txt) remain valid ignore candidates.
  const schemaSourceRe = /(^|\/)(migrations|seeds?|prisma|drizzle)(\/|$)|^(supabase|db|database)\//i;
  for (const f of large) {
    if (!dumpRe.test(f.file)) continue;
    const isDocsNonSqlDump = f.file.startsWith("docs/") && !/\.sql$/i.test(f.file);
    if (!isDocsNonSqlDump && schemaSourceRe.test(f.file)) continue;
    const parts = f.file.split("/");
    const key = parts.length > 2 && parts[0] === "docs" ? parts.slice(0, -1).join("/") : parts[0];
    if (parts.length === 1) continue;
    const e = byTop.get(key) || { dir: key + "/", files: 0, bytes: 0 };
    e.files++;
    e.bytes += f.bytes;
    byTop.set(key, e);
  }
  const ignoreFile = [".kilocodeignore", ".cursorignore", ".codeiumignore", ".aiignore"].find((n) => existsSync(join(dir, n)));
  const ignoreText = ignoreFile ? await readFile(join(dir, ignoreFile), "utf8") : "";
  const ignoreCandidates = [...byTop.values()]
    .filter((e) => e.bytes >= 200_000)
    .filter((e) => !ignoreText.split(/\r?\n/).some((l) => l.trim().replace(/\/$/, "") === e.dir.replace(/\/$/, "")))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 6)
    .map((e) => ({ dir: e.dir, files: e.files, estTokens: estTokens(e.bytes) }));
  const entryBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const largeBytes = large.reduce((sum, f) => sum + f.bytes, 0);
  // A focused read is ~160 lines; the saving is what a whole-file read would cost on top of that.
  const focusedBytes = large.reduce((sum, f) => sum + Math.min(f.bytes, Math.round((f.bytes / f.lines) * 160)), 0);
  return {
    installed: Boolean(m),
    entryFiles: entries.map((e) => ({ ...e, estTokens: estTokens(e.bytes) })),
    alwaysLoadedEstTokens: estTokens(entryBytes),
    maps: { files: mapFiles, estTokens: estTokens(mapBytes) },
    source: { files: sourceFiles, estTokens: estTokens(sourceBytes) },
    largeFiles: {
      count: large.length,
      wholeReadEstTokens: estTokens(largeBytes),
      focusedReadEstTokens: estTokens(focusedBytes),
      top: large.slice(0, 10).map((f) => ({ file: f.file, lines: f.lines, estTokens: estTokens(f.bytes) }))
    },
    ignoreFile: ignoreFile || null,
    ignoreCandidates,
    kiloPlugin: {
      installed: existsSync(join(dir, ...KILO_PLUGIN_DEST.split("/"))),
      activity: await pluginActivity(dir)
    }
  };
}
/** Collect token usage from an agent session log (JSONL or JSON). Reads numbers only, never message text. */
function collectUsage(node, acc, seen) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectUsage(item, acc, seen);
    return;
  }
  const stamp = (ts) => {
    if (typeof ts !== "string" && typeof ts !== "number") return;
    const t = typeof ts === "number" ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts);
    if (Number.isFinite(t)) {
      acc.first = Math.min(acc.first, t);
      acc.last = Math.max(acc.last, t);
    }
  };
  const ts = node.timestamp ?? node.created_at ?? node.time;
  // OpenCode/Kilo exports use time: { created, completed } in epoch ms.
  if (ts && typeof ts === "object" && !Array.isArray(ts)) {
    stamp(ts.created);
    stamp(ts.completed);
  } else stamp(ts);
  // OpenCode/Kilo export: assistant message info carries tokens { input, output, reasoning, cache: { read, write } }.
  // step-finish parts repeat the same numbers per step, so only assistant-role nodes are counted.
  const tk = node.tokens;
  if (node.role === "assistant" && tk && typeof tk === "object" && !Array.isArray(tk) && !node.usage) {
    const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const input = n(tk.input);
    const output = n(tk.output) + n(tk.reasoning);
    const cacheRead = n(tk.cache?.read);
    const cacheWrite = n(tk.cache?.write);
    const key = typeof node.id === "string" ? node.id : null;
    if (input + output + cacheRead + cacheWrite > 0 && !(key && seen.has(key))) {
      if (key) seen.add(key);
      acc.input += input;
      acc.output += output;
      acc.cacheRead += cacheRead;
      acc.cacheWrite += cacheWrite;
      acc.records++;
      acc.assistantRecords++;
    }
  }
  // OpenCode/Kilo: one step-finish part per model call inside an assistant message; user-role messages are user turns.
  const unitId = typeof node.id === "string" ? node.id : null;
  if (node.type === "step-finish") {
    if (!(unitId && seen.has(`step:${unitId}`))) {
      if (unitId) seen.add(`step:${unitId}`);
      acc.stepFinishes++;
    }
  }
  if (node.role === "user" && unitId && !node.usage && !seen.has(`user:${unitId}`)) {
    seen.add(`user:${unitId}`);
    acc.userTurns++;
  }
  const u = node.usage;
  if (u && typeof u === "object" && !Array.isArray(u)) {
    const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    // OpenAI Responses API: input_tokens INCLUDES input_tokens_details.cached_tokens.
    const responsesCached = n(u.input_tokens_details?.cached_tokens);
    const cacheRead = n(u.cache_read_input_tokens) || responsesCached || n(u.prompt_tokens_details?.cached_tokens) || n(u.cached_tokens);
    const cacheWrite = n(u.cache_creation_input_tokens);
    // Anthropic-style input_tokens excludes cache; OpenAI Chat prompt_tokens and Responses input_tokens include cached tokens.
    const input = "input_tokens" in u
      ? (responsesCached && !n(u.cache_read_input_tokens) ? Math.max(0, n(u.input_tokens) - responsesCached) : n(u.input_tokens))
      : Math.max(0, n(u.prompt_tokens) - cacheRead);
    const output = "output_tokens" in u ? n(u.output_tokens) : n(u.completion_tokens);
    const id = node.id ?? node.message_id ?? node.uuid;
    const key = typeof id === "string" ? id : null;
    // Some hosts log one line per content block with the same message id and identical usage.
    if (input + output + cacheRead + cacheWrite > 0 && !(key && seen.has(key))) {
      if (key) seen.add(key);
      acc.input += input;
      acc.output += output;
      acc.cacheRead += cacheRead;
      acc.cacheWrite += cacheWrite;
      acc.records++;
      acc.modelCalls++;
      // Agent step / turn ids only when the log actually carries them; several calls can share one step.
      const stepId = node.step_id ?? node.stepId ?? node.turn_id ?? node.turnId;
      if (typeof stepId === "string" || typeof stepId === "number") acc.stepIds.add(String(stepId));
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "usage") continue;
    if (v && typeof v === "object") collectUsage(v, acc, seen);
  }
}
async function measureSession(file) {
  if (!file) throw new Error("--session/--compare needs a file path");
  const path = resolve(file);
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`Session log not found: ${path}`);
  }
  const acc = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, first: Infinity, last: -Infinity,
    records: 0, modelCalls: 0, assistantRecords: 0, stepFinishes: 0, userTurns: 0, stepIds: new Set()
  };
  const seen = new Set();
  let parsedAny = false;
  try {
    collectUsage(JSON.parse(text), acc, seen);
    parsedAny = true;
  } catch {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        collectUsage(JSON.parse(line), acc, seen);
        parsedAny = true;
      } catch {}
    }
  }
  if (!parsedAny) throw new Error(`Not a JSON/JSONL session log: ${path}`);
  if (!acc.records) throw new Error(`No token usage records found in: ${path}`);
  const total = acc.input + acc.output + acc.cacheRead + acc.cacheWrite;
  const seconds = Number.isFinite(acc.first) && acc.last > acc.first ? Math.round((acc.last - acc.first) / 1000) : null;
  // Separate units; null = this log does not expose that unit (never inferred from another one).
  const calls = acc.modelCalls + acc.stepFinishes;
  return {
    usageRecords: acc.records,
    modelCalls: calls || null,
    agentSteps: acc.stepIds.size || null,
    assistantRecords: acc.assistantRecords || null,
    userTurns: acc.userTurns || null,
    inputTokens: acc.input,
    cacheReadTokens: acc.cacheRead,
    cacheWriteTokens: acc.cacheWrite,
    outputTokens: acc.output,
    totalTokens: total,
    wallSeconds: seconds,
    tokensPerRecord: Math.round(total / acc.records),
    tokensPerModelCall: calls ? Math.round(total / calls) : null
  };
}
function pct(before, after) {
  if (!before) return "n/a";
  const d = ((after - before) / before) * 100;
  return `${d > 0 ? "+" : ""}${d.toFixed(1)}%`;
}
function fmt(n) {
  return n === null || n === undefined ? "n/a" : n.toLocaleString("en-US");
}
async function measureKilo() {
  const kilo = await import(pathToFileURL(join(PACKAGE_ROOT, "scripts", "kilo-usage.mjs")).href);
  const handle = await kilo.openKiloDb(parsed.values["--db"] || kilo.defaultKiloDb());
  try {
    const ids = parsed.positional;
    if (!ids.length || ids[0] === "list") {
      const rows = kilo.listSessions(handle, { dirFilter: parsed.values["--dir"], max: Number(parsed.values["--max"] || 10) });
      if (jsonOut) log(JSON.stringify(rows, null, 2));
      else for (const r of rows) log(`${r.id}  ${r.when}  ${r.title}`);
      if (!ids.length) log("Compare: measure --kilo <before-session-id> <after-session-id>");
      return;
    }
    const results = ids.map((id) => kilo.sessionUsage(handle, id) || { session: id, error: "no rows for this session id" });
    log(jsonOut ? JSON.stringify(results, null, 2) : kilo.formatComparison(results));
  } finally {
    handle.db.close();
  }
}
async function pluginActivity(dir) {
  const path = join(dir, ".kilo", "token-optimizer-log.jsonl");
  if (!existsSync(path)) return null;
  const out = { blocked: 0, compacted: 0, charsSaved: 0, readsWidened: 0, readsDeduped: 0, lockfileReadsBlocked: 0 };
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.kind === "blocked") out.blocked++;
      if (e.kind === "compacted" || e.kind === "read-deduped") {
        if (e.kind === "compacted") out.compacted++;
        else out.readsDeduped++;
        out.charsSaved += Math.max(0, (e.beforeChars || 0) - (e.afterChars || 0));
      }
      if (e.kind === "read-widened") out.readsWidened++;
      if (e.kind === "lockfile-read-blocked") out.lockfileReadsBlocked++;
    } catch {}
  }
  return out;
}
async function measure() {
  if (args.includes("--kilo")) return measureKilo();
  const sessionFile = parsed.values["--session"];
  const compareFile = parsed.values["--compare"];
  if ("--compare" in parsed.values && !("--session" in parsed.values)) throw new Error("--compare requires --session <before-log>");
  if ("--session" in parsed.values) {
    const before = await measureSession(sessionFile);
    const after = "--compare" in parsed.values ? await measureSession(compareFile) : null;
    if (jsonOut) {
      log(JSON.stringify(after ? { before, after } : before, null, 2));
      return;
    }
    const rows = [
      ["usage records", "usageRecords"],
      ["model calls", "modelCalls"],
      ["agent steps", "agentSteps"],
      ["assistant records", "assistantRecords"],
      ["user turns", "userTurns"],
      ["input tokens", "inputTokens"],
      ["cache-read tokens", "cacheReadTokens"],
      ["cache-write tokens", "cacheWriteTokens"],
      ["output tokens", "outputTokens"],
      ["total tokens", "totalTokens"],
      ["tokens per record", "tokensPerRecord"],
      ["tokens per call", "tokensPerModelCall"],
      ["wall time (s)", "wallSeconds"]
    ];
    log(after ? "session comparison (measured from logs)" : "session usage (measured from log)");
    for (const [label, key] of rows) {
      if (after) log(`${label.padEnd(20)} ${fmt(before[key]).padStart(14)} -> ${fmt(after[key]).padStart(14)}  ${before[key] === null || after[key] === null ? "n/a" : pct(before[key], after[key])}`);
      else log(`${label.padEnd(20)} ${fmt(before[key]).padStart(14)}`);
    }
    if (after) log("note: only compare runs of the same task on the same model; one pair is an anecdote, not a benchmark.");
    return;
  }
  await assertTargetDirectory(target);
  const r = await measureStatic(target);
  if (jsonOut) {
    log(JSON.stringify(r, null, 2));
    return;
  }
  log(`static context estimate (~4 bytes/token; not a measured saving) installed=${r.installed}`);
  for (const e of r.entryFiles) log(`entry ${e.file}: ${fmt(e.bytes)} bytes ~${fmt(e.estTokens)} tokens (re-sent every turn)`);
  if (!r.entryFiles.length) log("entry: none (no AGENTS.md / CLAUDE.md)");
  log(`maps: ${r.maps.files} files ~${fmt(r.maps.estTokens)} tokens (read on demand)`);
  log(`source: ${r.source.files} text files ~${fmt(r.source.estTokens)} tokens`);
  log(`large files (>250 lines): ${r.largeFiles.count}; whole-read ~${fmt(r.largeFiles.wholeReadEstTokens)} tokens vs focused-read ~${fmt(r.largeFiles.focusedReadEstTokens)} tokens`);
  for (const f of r.largeFiles.top) log(`  ${f.file} (${f.lines} lines, ~${fmt(f.estTokens)} tokens)`);
  if (r.ignoreCandidates.length) {
    log(`ignore candidates (large dumps the agent never needs; add to ${r.ignoreFile || ".kilocodeignore or your agent's ignore file"}):`);
    for (const c of r.ignoreCandidates) log(`  ${c.dir} (${c.files} files, ~${fmt(c.estTokens)} tokens)`);
  }
  if (r.kiloPlugin.installed) {
    const a = r.kiloPlugin.activity;
    log(a
      ? `kilo plugin: blocked ${a.blocked} install/build/dev commands; compacted ${a.compacted} outputs; skipped ${a.readsDeduped} repeat reads; widened ${a.readsWidened} small reads; blocked ${a.lockfileReadsBlocked} lock file reads; ~${fmt(estTokens(a.charsSaved))} tokens removed before the model saw them`
      : "kilo plugin: installed, no activity recorded yet (reload the agent window)");
  }
  if (r.alwaysLoadedEstTokens > 2000) log("action=entry point is over ~8KB; slim it (it is re-sent on every turn)");
  log("For a real before/after number: measure --kilo <before-id> <after-id> (Kilo Code), or measure --session <before.jsonl> --compare <after.jsonl>");
}
async function main() {
  if (command === "init") await init();
  else if (command === "profile") log(JSON.stringify(await profile(target), null, 2));
  else if (command === "doctor") await doctor();
  else if (command === "measure") await measure();
  else if (command === "uninstall") await uninstall();
  else {
    console.log(`AI Coding Token Optimizer ${VERSION}
Usage:
  npx ai-coding-token-optimizer init [path] [--dry-run] [--with-rules] [--with-speed] [--with-kilo-plugin] [--with-opencode-plugin] [--with-claude-hooks] [--with-ignore]
  npx ai-coding-token-optimizer profile [path]
  npx ai-coding-token-optimizer doctor [path]
  npx ai-coding-token-optimizer measure [path] [--json]
  npx ai-coding-token-optimizer measure --session <log.jsonl> [--compare <log.jsonl>] [--json]
  npx ai-coding-token-optimizer measure --kilo [list] [--dir <text>] [--max <n>] [--db <kilo.db>]
  npx ai-coding-token-optimizer measure --kilo <before-session-id> <after-session-id> [--json]
  npx ai-coding-token-optimizer uninstall [path] --yes [--dry-run]
`);
  }
}
main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
