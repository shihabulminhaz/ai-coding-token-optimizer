import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");
const pluginUrl = pathToFileURL(join(process.cwd(), "plugins", "kilo", "ai-coding-token-optimizer.js")).href;

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-252-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("v2.5.2 (a): kilo plugin allows build commands by default and blocks them only with .kilo/block-build", () => withDir(async (dir) => {
  const { AiCodingTokenOptimizer: P } = await import(pluginUrl);
  const hooks = await P({ directory: dir });
  const before = (command) => hooks["tool.execute.before"]({ tool: "bash", sessionID: "s1" }, { args: { command } });

  // Builds allowed by default
  await before("npm run build");
  await before("vite build");
  await before("bun run build");
  // Installs & dev servers still blocked
  await assert.rejects(before("npm install"), /package install/);
  await assert.rejects(before("npm run dev"), /dev server/);

  // Opt-in build blocking via .kilo/block-build
  await mkdir(join(dir, ".kilo"), { recursive: true });
  await writeFile(join(dir, ".kilo", "block-build"), "");
  await assert.rejects(before("npm run build"), /full build/);
  await assert.rejects(before("vite build"), /full build/);
}));

test("v2.5.2 (b): Vite + React Router project is not mislabeled as Next.js filesystem routing", () => withDir(async (dir) => {
  await mkdir(join(dir, "src", "pages", "storefront"), { recursive: true });
  await mkdir(join(dir, "src", "components"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "vite-spa",
    dependencies: { react: "19.0.0", "react-router-dom": "6.0.0" },
    devDependencies: { vite: "6.0.0" }
  }));
  await writeFile(join(dir, "src", "App.tsx"), [
    'import { Route } from "react-router-dom";',
    'export function App() { return (<><Route path="/" element={<Home />} /><Route path="/checkout" element={<Checkout />} /><Route path="/admin/orders" element={<Orders />} /></>); }'
  ].join("\n"));
  await writeFile(join(dir, "src", "pages", "storefront", "Home.tsx"), "export default function Home() { return null; }\n");
  await writeFile(join(dir, "src", "pages", "storefront", "Checkout.tsx"), "export default function Checkout() { return null; }\n");
  await writeFile(join(dir, "src", "pages", "Orders.tsx"), "export default function Orders() { return null; }\n");
  // Add >500 files so size=large and ROUTES.md is generated
  for (let i = 0; i < 12; i++) {
    await writeFile(join(dir, "src", "pages", `Page${i}.tsx`), `export default function Page${i}() { return null; }\n`);
  }
  for (let i = 0; i < 500; i++) {
    await writeFile(join(dir, "src", "components", `C${i}.tsx`), `export const C${i} = () => null;\n`);
  }

  await exec(process.execPath, [cli, "init", dir]);
  const productMap = await readFile(join(dir, "docs", "map", "PRODUCT.md"), "utf8");
  assert.doesNotMatch(productMap, /Next\.js filesystem routing/);
  assert.match(productMap, /React Router \(Vite\/SPA\)/);
  assert.match(productMap, /\/admin\/orders/);
  assert.match(productMap, /src\/pages\/Orders\.tsx/);
}));

test("v2.5.2 (c): bun.lock & deno.lock excluded from source/read; docs/migration/fingerprints detected while supabase/migrations protected", () => withDir(async (dir) => {
  await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
  await mkdir(join(dir, "docs", "migration", "fingerprints"), { recursive: true });
  const bigSql = Array.from({ length: 3000 }, (_, i) => `-- sql line ${i} ${"x".repeat(80)}`).join("\n");
  const bigDump = Array.from({ length: 3000 }, (_, i) => `fingerprint row ${i} ${"y".repeat(80)}`).join("\n");
  await writeFile(join(dir, "supabase", "migrations", "001_init.sql"), bigSql);
  await writeFile(join(dir, "docs", "migration", "fingerprints", "source-phase1.txt"), bigDump);
  await writeFile(join(dir, "bun.lock"), bigDump);
  await writeFile(join(dir, "deno.lock"), bigDump);

  const { stdout } = await exec(process.execPath, [cli, "measure", dir, "--json"]);
  const m = JSON.parse(stdout);
  const dirs = m.ignoreCandidates.map((c) => c.dir);
  assert.ok(dirs.includes("docs/migration/fingerprints/"), "docs/migration/fingerprints/ must be suggested as ignore candidate");
  assert.ok(!dirs.some((d) => d.includes("supabase")), "supabase/migrations must NEVER be suggested for ignore");
  assert.ok(!m.largeFiles.top.some((f) => f.file === "bun.lock" || f.file === "deno.lock"), "bun.lock and deno.lock must be excluded from source files");

  // Plugin also blocks whole-file reads of bun.lock and deno.lock
  const { AiCodingTokenOptimizer: P } = await import(pluginUrl);
  const hooks = await P({ directory: dir });
  await assert.rejects(hooks["tool.execute.before"]({ tool: "read", sessionID: "s1" }, { args: { filePath: "bun.lock" } }), /lock files are huge/);
  await assert.rejects(hooks["tool.execute.before"]({ tool: "read", sessionID: "s1" }, { args: { filePath: "deno.lock" } }), /lock files are huge/);
}));

test("v2.5.2 (d): GEMINI.md compact 1-line AGENTS.md pointer is preserved and measured", () => withDir(async (dir) => {
  await writeFile(join(dir, "AGENTS.md"), "# Project Rules\n");
  await writeFile(join(dir, "GEMINI.md"), "AGENTS.md দেখো।\n");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo" }));

  const { stdout } = await exec(process.execPath, [cli, "init", dir]);
  assert.match(stdout, /Preserved compact GEMINI\.md pointer/);
  assert.equal(await readFile(join(dir, "GEMINI.md"), "utf8"), "AGENTS.md দেখো।\n");

  const { stdout: mOut } = await exec(process.execPath, [cli, "measure", dir, "--json"]);
  const m = JSON.parse(mOut);
  assert.ok(m.entryFiles.some((e) => e.file === "GEMINI.md"), "measure must include GEMINI.md");
}));

test("v2.5.2 (e): init --with-ignore creates .kilocodeignore with lockfiles/dist/dumps and never ignores supabase/migrations or src/types", () => withDir(async (dir) => {
  await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
  await mkdir(join(dir, "docs", "migration", "fingerprints"), { recursive: true });
  const big = Array.from({ length: 3000 }, (_, i) => `row ${i} ${"z".repeat(80)}`).join("\n");
  await writeFile(join(dir, "supabase", "migrations", "001.sql"), big);
  await writeFile(join(dir, "docs", "migration", "fingerprints", "dump.txt"), big);
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo" }));

  await exec(process.execPath, [cli, "init", dir, "--with-ignore"]);
  const ig = await readFile(join(dir, ".kilocodeignore"), "utf8");
  assert.match(ig, /^dist\/$/m);
  assert.match(ig, /^package-lock\.json$/m);
  assert.match(ig, /^bun\.lock$/m);
  assert.match(ig, /^deno\.lock$/m);
  assert.match(ig, /^\*\.log$/m);
  assert.match(ig, /^docs\/migration\/fingerprints\/$/m);
  assert.doesNotMatch(ig, /^supabase\/migrations/m);
  assert.doesNotMatch(ig, /^supabase\/functions/m);
  assert.doesNotMatch(ig, /^src\/types/m);

  // Doctor reports no profile drift and uninstall removes pristine .kilocodeignore
  const { stdout: doc } = await exec(process.execPath, [cli, "doctor", dir]);
  assert.match(doc, /profile_drift=false/);
  await exec(process.execPath, [cli, "uninstall", dir, "--yes"]);
  assert.equal(existsSync(join(dir, ".kilocodeignore")), false);
}));

test("v2.5.2 (f): --with-kilo-plugin ensures .kilo/.gitignore ignores token-optimizer-log.jsonl", () => withDir(async (dir) => {
  await mkdir(join(dir, ".kilo"), { recursive: true });
  await writeFile(join(dir, ".kilo", ".gitignore"), "node_modules\nagent-manager.json\n");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo" }));

  await exec(process.execPath, [cli, "init", dir, "--with-kilo-plugin"]);
  const gi = await readFile(join(dir, ".kilo", ".gitignore"), "utf8");
  assert.match(gi, /^token-optimizer-log\.jsonl$/m);
  assert.match(gi, /^agent-manager\.json$/m);
}));

test("v2.5.2 (g): DEDUPE_WITHIN_CALLS=12 dedupes repeat reads across an 8-call grep/edit cycle", () => withDir(async (dir) => {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "Big.tsx"), Array.from({ length: 1000 }, (_, i) => `const x${i} = ${i};`).join("\n"));
  const { AiCodingTokenOptimizer: P } = await import(pluginUrl);
  const hooks = await P({ directory: dir });
  let n = 0;
  const call = async (tool, args) => {
    const callID = `c${++n}`;
    const out = { args: { ...args } };
    await hooks["tool.execute.before"]({ tool, sessionID: "s1", callID }, out);
    const res = { output: "X".repeat(2500) };
    await hooks["tool.execute.after"]({ tool, sessionID: "s1", callID }, res);
    return res.output;
  };
  await call("read", { filePath: "src/Big.tsx", offset: 0, limit: 300 });
  for (let i = 0; i < 8; i++) await call("grep", { pattern: "x" });
  const repeat = await call("read", { filePath: "src/Big.tsx", offset: 0, limit: 300 });
  assert.match(repeat, /unchanged since you read them/, "must still dedupe after 8 intervening tool calls (window=12)");
}));
