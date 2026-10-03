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

const markerStart = "<!-- ai-coding-token-optimizer:start -->";
const markerEnd = "<!-- ai-coding-token-optimizer:end -->";
const EXCLUDED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "coverage", ".turbo",
  ".venv", "vendor", "__pycache__", ".parcel-cache", ".output", "out", "storage", "tmp"
]);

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
  const n = files.length;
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

async function init() {
  await assertTargetDirectory(target);
  const p = await profile(target);
  log(`profile: files=${p.files} size=${p.size} monorepo=${p.monorepo}`);

  const manifestPath = join(target, ".ai-coding-token-optimizer.json");
  const previous = await readManifest(manifestPath);
  const created = new Set(previous?.managed || []);
  const createdState = { ...(previous?.createdState || {}) };
  const modifiedEntries = new Set(previous?.modifiedEntries || []);
  const entryCandidates = ["AGENTS.md", "CLAUDE.md"];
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
  const sourceDirs = ["src", "app", "cmd", "lib"].filter((name) => existsSync(join(target, name)));

  const mapPath = join(target, "docs", "map", "PRODUCT.md");
  if (p.size !== "small" || p.monorepo) {
    const rows = [
      ["Agent entry", entryName, "Always-loaded optimizer/project rules"],
      ...sourceDirs.map((name) => ["Source", `${name}/`, `Application source area; verify actual contents`]),
      ...p.packages.map((pkg) => ["Package", pkg.path + "/", pkg.description || "Package/app area; inspect local README/package manifest"])
    ];
    const mapText = [
      "# Product Map",
      "",
      "<!-- Managed navigation index; update only meaningful paths. -->",
      "",
      "| Area | Path | Purpose |",
      "|---|---|---|",
      ...rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} |`),
      ""
    ].join("\n");
    await writeIfMissing(mapPath, mapText, created, createdState);
  }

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
      await writeIfMissing(packageMap, text, created, createdState);
    }
  }

  const domainMaps = [];
  if (p.db) domainMaps.push(["DATABASE.md", "# Database Map\n\nDocument tables, schema/migrations, functions, and RLS locations after inspecting actual source. Never store connection strings or secrets here.\n"]);
  if (p.auth) domainMaps.push(["AUTH.md", "# Authentication & Authorization Map\n\nDocument auth flow, protected routes, server enforcement, roles, and RLS only after verifying actual source. Never trust this map over middleware/server/data-layer behavior.\n"]);
  if (p.operations) domainMaps.push(["OPERATIONS.md", "# Operations Map\n\nDocument build/test/CI/deploy/recovery procedures and config names only. Do not store secrets or private connection strings.\n"]);
  if (p.content) domainMaps.push(["CONTENT.md", "# Content Map\n\nDocument content sources, templates, CMS/publishing locations, and ownership only when useful to repeated discovery.\n"]);

  for (const [name, text] of domainMaps) {
    await writeIfMissing(join(target, "docs", "map", name), text, created, createdState);
  }

  const mergedManaged = [...created].filter((value, index, arr) => arr.indexOf(value) === index);
  const manifest = {
    version: "2.1.0",
    managed: mergedManaged,
    createdState,
    modifiedEntries: [...modifiedEntries],
    entry: entryName,
    profile: p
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
    console.log(`AI Coding Token Optimizer 2.1.0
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
