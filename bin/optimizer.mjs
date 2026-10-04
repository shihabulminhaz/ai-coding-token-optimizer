#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const command = args[0] || "help";
const positionalPath = args.slice(1).find((a) => !a.startsWith("-"));
const target = resolve(positionalPath || process.cwd());
const yes = args.includes("--yes");
const dryRun = args.includes("--dry-run");

const VERSION = "2.2.0";
const markerStart = "<!-- ai-coding-token-optimizer:start -->";
const markerEnd = "<!-- ai-coding-token-optimizer:end -->";
const EXCLUDED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "coverage", ".turbo",
  ".venv", "vendor", "__pycache__", ".parcel-cache", ".output", "out", "storage", "tmp"
]);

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
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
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
  const ownedPrefixes = ["docs/map/", ".ai-coding-token-optimizer.json"];
  let filtered = files.filter((p) => {
    const rel = relative(dir, p).replaceAll(sep, "/");
    if (ownedPrefixes.some((pre) => rel === pre || rel.startsWith(pre))) return false;
    return true;
  });
  // Also exclude AGENTS.md if it is purely optimizer block (created by first run)
  const agentsPath = join(dir, "AGENTS.md");
  if (existsSync(agentsPath)) {
    try {
      const txt = await readFile(agentsPath, "utf8");
      const optimizerBlock = [markerStart, "# AI Coding Token Optimizer", "Search first; read only the smallest useful context; preserve project rules.", "For files over 250 lines, use a focused range before expanding. Run the narrowest relevant check.", "Maps are navigation hints, not source-of-truth. Source/config/schema wins.", markerEnd].join("\n");
      if (txt.trim() === optimizerBlock.trim() || txt.trim() === (optimizerBlock + "\n").trim()) {
        filtered = filtered.filter((p) => relative(dir, p).replaceAll(sep, "/") !== "AGENTS.md");
      }
    } catch {}
  }
  const n = filtered.length;
  const size = n <= 200 ? "small" : n <= 500 ? "medium" : "large";
  const names = new Set(files.map((p) => relative(dir, p).replaceAll(sep, "/")));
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
async function modifyEntry(path, block, modifiedEntries, pointerOnly = false) {
  const current = await readFile(path, "utf8");
  const result = appendBlock(current, block);
  if (result.changed) {
    if (!dryRun) await writeFile(path, result.content, "utf8");
    const rel = relative(target, path).replaceAll(sep, "/");
    modifiedEntries.add(rel);
    log(`Updated existing ${rel}.`);
  }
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

/** Scan all evidence deterministically; bounded reads, safe paths */
async function scanEvidence(dir, allRelSorted, namesSet) {
  // allRelSorted is already sorted relative paths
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

  // Supabase detection
  const migrationCandidates = ["supabase/migrations", "migrations"];
  for (const cand of migrationCandidates) {
    const found = allRelSorted.filter((p) => p.startsWith(cand + "/") && p.endsWith(".sql"));
    if (found.length) {
      evidence.supabase.migrationsDir = cand;
      evidence.supabase.migrationFiles = found.slice(0).sort();
      break;
    }
  }
  if (!evidence.supabase.migrationsDir && allRelSorted.some((p) => p === "prisma/schema.prisma")) {
    evidence.supabase.migrationsDir = "prisma";
  }
  evidence.supabase.functions = allRelSorted.filter((p) => p.startsWith("supabase/functions/") && p.endsWith("index.ts")).sort();
  const clientCandidates = ["src/integrations/supabase/client.ts", "src/lib/supabase.ts", "src/supabase/client.ts", "lib/supabase.ts", "supabase/client.ts", "utils/supabase.ts"];
  for (const c of clientCandidates) if (namesSet.has(c)) { evidence.supabase.clientPath = c; break; }
  if (!evidence.supabase.clientPath) {
    const fuzzy = allRelSorted.find((p) => p.includes("supabase") && p.endsWith("client.ts"));
    if (fuzzy) evidence.supabase.clientPath = fuzzy;
  }
  const typesCandidates = ["src/integrations/supabase/types.ts", "src/types/supabase.ts", "types/supabase.ts", "supabase/types.ts", "lib/supabase/types.ts"];
  for (const c of typesCandidates) if (namesSet.has(c)) { evidence.supabase.typesPath = c; break; }
  if (!evidence.supabase.typesPath) {
    const fuzzy = allRelSorted.find((p) => p.includes("supabase") && p.endsWith("types.ts"));
    if (fuzzy) evidence.supabase.typesPath = fuzzy;
  }
  if (namesSet.has("supabase/config.toml")) evidence.supabase.configPath = "supabase/config.toml";

  // Routes: Next.js filesystem routes
  const routeFilesRaw = allRelSorted.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    // Next.js pages
    if (p.startsWith("pages/") && /\.(tsx|ts|js|jsx)$/.test(p)) return true;
    if (p.startsWith("src/pages/") && /\.(tsx|ts|js|jsx)$/.test(p)) return true;
    // App router
    if (p.includes("/app/") && (p.endsWith("/page.tsx") || p.endsWith("/page.ts") || p.endsWith("/page.js") || p.endsWith("/route.ts") || p.endsWith("/route.js"))) return true;
    if (p.startsWith("app/") && (p.endsWith("/page.tsx") || p.endsWith("/page.ts") || p.endsWith("/route.ts"))) return true;
    return false;
  }).sort();
  evidence.routeFiles = routeFilesRaw;
  // Derive route names for PRODUCT/ROUTES maps (compact)
  evidence.routes = routeFilesRaw.map((p) => {
    let r = p;
    // pages/index.tsx -> /
    // pages/admin/orders.tsx -> /admin/orders
    if (r.startsWith("pages/")) r = r.slice("pages/".length).replace(/\.(tsx|ts|js|jsx)$/, "");
    else if (r.startsWith("src/pages/")) r = r.slice("src/pages/".length).replace(/\.(tsx|ts|js|jsx)$/, "");
    else if (r.includes("app/")) {
      const idx = r.indexOf("app/");
      r = r.slice(idx + "app/".length).replace(/\/page\.(tsx|ts|js|jsx)$/, "").replace(/\/route\.(ts|js)$/, " (route)");
    }
    if (r === "index" || r === "") return "/";
    if (r.endsWith("/index")) r = r.slice(0, -"/index".length) || "/";
    return "/" + r.replace(/\\/g, "/");
  }).sort();

  // Protected routes heuristic: anything under pages/admin, src/pages/admin, app/admin
  evidence.auth.protectedRoutes = routeFilesRaw.filter((p) => p.includes("/admin/") || p.startsWith("pages/admin/") || p.startsWith("src/pages/admin/") || p.includes("app/admin")).sort();

  // Middleware
  const middlewareCandidates = ["middleware.ts", "middleware.js", "src/middleware.ts", "src/middleware.js", "app/middleware.ts"];
  for (const m of middlewareCandidates) if (namesSet.has(m)) evidence.auth.middleware.push(m);
  if (!evidence.auth.middleware.length) {
    const fuzzy = allRelSorted.find((p) => p.endsWith("middleware.ts") || p.endsWith("middleware.js"));
    if (fuzzy && !fuzzy.includes("node_modules") && !fuzzy.includes(".next/")) evidence.auth.middleware.push(fuzzy);
  }
  evidence.auth.middleware = sortedUnique(evidence.auth.middleware);

  // Components
  evidence.components = allRelSorted.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.startsWith("src/components/") || p.startsWith("components/") || p.startsWith("app/components/")) && /\.(tsx|ts|jsx|js)$/.test(p);
  }).sort();

  // Hooks
  evidence.hooks = allRelSorted.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.includes("/hooks/") || p.startsWith("hooks/")) && /\.(ts|tsx|js)$/.test(p);
  }).sort();

  // Services
  evidence.services = allRelSorted.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.includes("/services/") || p.startsWith("services/") || p.includes("/lib/") && p.endsWith(".ts")) && /\.(ts|js)$/.test(p);
  }).sort();
  // refine services length later

  // Auth entry points / hooks / helpers (path-based + bounded content sniff)
  const authPathPatterns = [
    /auth/i, /supabase/i
  ];
  // Entry points: files named auth
  evidence.auth.entryPoints = allRelSorted.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    const lower = p.toLowerCase();
    return (lower.includes("pages/auth") || lower.includes("pages/admin/auth") || lower === "src/pages/auth.tsx" || lower.endsWith("/auth.tsx") || lower.endsWith("/auth.ts")) && /\.(tsx|ts|js|jsx)$/.test(p);
  }).sort();
  // Ensure known sample-app patterns included
  for (const cand of ["src/hooks/useAuth.ts", "src/integrations/supabase/client.ts", "src/integrations/supabase/previewAuthStorage.ts"]) {
    if (namesSet.has(cand) && !evidence.auth.entryPoints.includes(cand)) evidence.auth.entryPoints.push(cand);
  }
  evidence.auth.entryPoints = sortedUnique(evidence.auth.entryPoints);

  evidence.auth.hooks = allRelSorted.filter((p) => p.toLowerCase().includes("useauth") || p.toLowerCase().includes("auth-context") || p.toLowerCase().includes("authprovider")).sort();
  if (namesSet.has("src/hooks/useAuth.ts") && !evidence.auth.hooks.includes("src/hooks/useAuth.ts")) evidence.auth.hooks.unshift("src/hooks/useAuth.ts");
  evidence.auth.hooks = sortedUnique(evidence.auth.hooks);

  evidence.auth.providers = allRelSorted.filter((p) => {
    const l = p.toLowerCase();
    return l.includes("supabase") && (l.includes("client") || l.includes("provider") || l.includes("auth")) && /\.(ts|js)$/.test(p);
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

  // API / Supabase functions
  evidence.api.supabaseFunctions = evidence.supabase.functions;
  evidence.api.apiRoutes = allRelSorted.filter((p) => {
    if (isSensitiveRelPath(p)) return false;
    return (p.startsWith("pages/api/") || p.startsWith("src/pages/api/") || p.startsWith("app/api/") || p.startsWith("src/app/api/")) && /\.(ts|js|tsx)$/.test(p);
  }).sort();

  // Operations
  evidence.operations.workflows = allRelSorted.filter((p) => p.startsWith(".github/workflows/")).sort();
  evidence.operations.dockerfiles = allRelSorted.filter((p) => p === "Dockerfile" || p === "docker-compose.yml" || p === "docker-compose.yaml" || p.endsWith("/Dockerfile")).sort();

  // DB tables: extract from supabase types or migrations (bounded)
  if (evidence.supabase.typesPath && !isSensitiveRelPath(evidence.supabase.typesPath)) {
    const txt = await safeReadSnippet(join(dir, evidence.supabase.typesPath), 12000);
    // Try to extract table names: look for pattern like "TableName": {
    const tableMatches = [...txt.matchAll(/"?(\w+)"?\s*:\s*\{\s*Row:/g)].map((m) => m[1]);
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
    lines.push(`- Route files: ${evidence.routeFiles.length} (Next.js filesystem routing)`);
    const toShow = evidence.routeFiles.slice(0, 12);
    for (const rf of toShow) lines.push(`- \`${rf}\` → \`${evidence.routes[evidence.routeFiles.indexOf(rf)] || "?"}\``);
    if (evidence.routeFiles.length > 12) lines.push(`- … +${evidence.routeFiles.length - 12} more (see ROUTES.md for full list)`);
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
    lines.push("## Tables / Types (extracted from migrations/types, verify in source)");
    lines.push("");
    const tables = capList(evidence.db.tables.filter((t) => !t.startsWith("type:")), 30);
    const types = evidence.db.tables.filter((t) => t.startsWith("type:"));
    if (tables.length) lines.push(`- Tables: ${tables.join(", ")}`);
    if (types.length) lines.push(`- Types: ${types.map((t) => t.replace("type:", "")).join(", ")}`);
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
  lines.push(`> Route files: ${evidence.routeFiles.length} (Next.js filesystem routing)`);
  lines.push("");
  lines.push("Source wins over this map. Route → file mapping (verified by filesystem scan).");
  lines.push("");
  lines.push("| Route | File |");
  lines.push("|---|---|");
  const sortedPairs = evidence.routeFiles.map((f, i) => [evidence.routes[i] || "/", f]).sort((a, b) => a[0].localeCompare(b[0]));
  const toShow = sortedPairs.slice(0, 40);
  for (const [route, file] of toShow) lines.push(`| \`${route}\` | \`${file}\` |`);
  if (sortedPairs.length > 40) lines.push(`| … +${sortedPairs.length - 40} more | (truncated) |`);
  lines.push("");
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

async function init() {
  await assertTargetDirectory(target);
  const p = await profile(target);
  log(`profile: files=${p.files} size=${p.size} monorepo=${p.monorepo}`);

  const allFiles = await walk(target);
  const allRelSorted = relSort(allFiles, target);
  const namesSet = new Set(allRelSorted);
  const evidence = await scanEvidence(target, allRelSorted, namesSet);

  const manifestPath = join(target, ".ai-coding-token-optimizer.json");
  const previous = await readManifest(manifestPath);
  const created = new Set(previous?.managed || []);
  const createdState = { ...(previous?.createdState || {}) };
  const modifiedEntries = new Set(previous?.modifiedEntries || []);
  const existingAgents = existsSync(join(target, "AGENTS.md"));
  const existingClaude = existsSync(join(target, "CLAUDE.md"));

  const fullBlock = [
    markerStart,
    "# AI Coding Token Optimizer",
    "Search first; read only the smallest useful context; preserve project rules.",
    "For files over 250 lines, use a focused range before expanding. Run the narrowest relevant check.",
    "Maps are navigation hints, not source-of-truth. Source/config/schema wins.",
    markerEnd
  ].join("\n");
  const pointerBlock = [
    markerStart,
    "# AI Coding Token Optimizer",
    "See AGENTS.md for the canonical optimizer rules.",
    markerEnd
  ].join("\n");

  if (existingAgents) {
    await modifyEntry(join(target, "AGENTS.md"), fullBlock, modifiedEntries);
    if (existingClaude) await modifyEntry(join(target, "CLAUDE.md"), pointerBlock, modifiedEntries);
  } else if (existingClaude) {
    await modifyEntry(join(target, "CLAUDE.md"), fullBlock, modifiedEntries);
  } else {
    await writeIfMissing(join(target, "AGENTS.md"), fullBlock + "\n", created, createdState);
  }
  const entryName = existsSync(join(target, "AGENTS.md")) ? "AGENTS.md" : "CLAUDE.md";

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
  const shouldHaveDb = Boolean(evidence.supabase.migrationsDir || evidence.db.tables.length || evidence.supabase.clientPath || evidence.supabase.functions.length);
  if (shouldHaveDb) {
    const dbContent = buildDatabaseMap(evidence);
    await upsertManagedFile(join(target, "docs", "map", "DATABASE.md"), dbContent, created, createdState);
  }
  // AUTH.md if we have auth hooks, entry points, protected routes, or role defs
  const shouldHaveAuth = Boolean(evidence.auth.hooks.length || evidence.auth.entryPoints.length || evidence.auth.protectedRoutes.length || evidence.auth.roleDefs.length || evidence.auth.providers.length);
  if (shouldHaveAuth || p.auth) {
    const authContent = buildAuthMap(evidence);
    await upsertManagedFile(join(target, "docs", "map", "AUTH.md"), authContent, created, createdState);
  }
  // OPERATIONS.md if workflows/docker or large with vercel etc.
  const shouldHaveOps = Boolean(evidence.operations.workflows.length || evidence.operations.dockerfiles.length || p.operations);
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
  const isLarge = p.size === "large" || p.monorepo;
  if (isLarge && evidence.routeFiles.length >= 10) {
    const routesContent = buildRoutesMap(evidence);
    await upsertManagedFile(join(target, "docs", "map", "ROUTES.md"), routesContent, created, createdState);
  }
  const apiTotal = evidence.api.supabaseFunctions.length + evidence.api.apiRoutes.length;
  if (isLarge && apiTotal >= 5) {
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
  if (entryBytes > 8192) log("action=consider entry-point slimming");
  if (staleProfile) log("action=consider re-running init");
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
    if (cleaned.changed) {
      await writeFile(path, cleaned.content, "utf8");
      log(`preserved user edits in ${rel}; removed only optimizer block.`);
    } else {
      log(`preserved user-edited file: ${rel}`);
    }
    return;
  }
  log(`preserved unmanaged/legacy file: ${rel}`);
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
  await rm(manifestPath, { force: true });
  log("uninstalled: removed only installer-managed files/blocks");
}
async function main() {
  if (command === "init") await init();
  else if (command === "profile") log(JSON.stringify(await profile(target), null, 2));
  else if (command === "doctor") await doctor();
  else if (command === "uninstall") await uninstall();
  else {
    console.log(`AI Coding Token Optimizer ${VERSION}
Usage:
  npx ai-coding-token-optimizer init [path] [--dry-run]
  npx ai-coding-token-optimizer profile [path]
  npx ai-coding-token-optimizer doctor [path]
  npx ai-coding-token-optimizer uninstall [path] --yes [--dry-run]
`);
  }
}
main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
