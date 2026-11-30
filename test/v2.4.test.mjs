import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");
const run = (args, opts = {}) => exec(process.execPath, [cli, ...args], opts);
const PLUGIN = ".kilo/plugin/ai-coding-token-optimizer.js";
async function withProject(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-24-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function files(dir, n, sub = "src") {
  await mkdir(join(dir, sub), { recursive: true });
  for (let i = 0; i < n; i++) await writeFile(join(dir, sub, `f${i}.ts`), "export {};\n");
}
const block = (text) => text.slice(text.indexOf("<!-- ai-coding-token-optimizer:start -->"), text.indexOf("<!-- ai-coding-token-optimizer:end -->"));

test("v2.4: entry block carries the measured rules and is sized to the project", () => withProject(async (dir) => {
  await files(dir, 5);
  await run(["init", dir]);
  const small = block(await readFile(join(dir, "AGENTS.md"), "utf8"));
  assert.match(small, /package installs, a full build or a dev server/);
  assert.match(small, /one generous range \(200-400 lines\)/);
  assert.match(small, /Batch independent reads/);
  assert.doesNotMatch(small, /docs\/map/);
  assert.ok(Buffer.byteLength(small) < 900, `small block is ${Buffer.byteLength(small)} bytes`);
}));

test("v2.4: large project block points to the generated area maps only", () => withProject(async (dir) => {
  await files(dir, 520);
  await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
  await writeFile(join(dir, "supabase", "migrations", "001.sql"), "CREATE TABLE public.orders (id int);\n");
  await run(["init", dir]);
  const large = block(await readFile(join(dir, "AGENTS.md"), "utf8"));
  assert.match(large, /docs\/map\/PRODUCT\.md/);
  const listed = large.match(/docs\/map\/\{([A-Z,]+)\}\.md/)[1].split(",");
  assert.ok(listed.includes("DATABASE"));
  assert.ok(!listed.includes("ROUTES") && !listed.includes("API"));
  for (const name of listed) assert.ok(existsSync(join(dir, "docs", "map", `${name}.md`)), `${name}.md listed but not generated`);
  assert.ok(Buffer.byteLength(large) < 1200);
}));

test("v2.4: --with-kilo-plugin installs the plugin, persists, and uninstall removes it", () => withProject(async (dir) => {
  await files(dir, 3);
  await mkdir(join(dir, ".kilo"));
  const { stdout: hint } = await run(["init", dir, "--dry-run"]);
  assert.match(hint, /Kilo Code detected/);
  await run(["init", dir, "--with-kilo-plugin"]);
  const source = await readFile(join(process.cwd(), "plugins", "kilo", "ai-coding-token-optimizer.js"), "utf8");
  assert.equal(await readFile(join(dir, PLUGIN), "utf8"), source.replace('"../opencode-v2/core.js"', '"../ai-coding-token-optimizer/core.js"'));
  await run(["init", dir]);
  const manifest = JSON.parse(await readFile(join(dir, ".ai-coding-token-optimizer.json"), "utf8"));
  assert.equal(manifest.options.kiloPlugin, true);
  assert.match((await run(["doctor", dir])).stdout, /kilo_plugin=present/);
  await run(["uninstall", dir, "--yes"]);
  assert.equal(existsSync(join(dir, PLUGIN)), false);
  assert.equal(existsSync(join(dir, ".kilo")), true); // the agent's own folder stays
}));

test("v2.4: kilo plugin exports exactly one plugin function", async () => {
  const mod = await import(pathToFileURL(join(process.cwd(), "plugins", "kilo", "ai-coding-token-optimizer.js")).href);
  assert.deepEqual(Object.keys(mod), ["AiCodingTokenOptimizer"]);
  assert.equal(typeof mod.AiCodingTokenOptimizer, "function");
});

test("v2.4: kilo plugin blocks installs/dev servers (build opt-in), honours the allow file, and logs numbers only", () => withProject(async (dir) => {
  const { AiCodingTokenOptimizer: P } = await import(pathToFileURL(join(process.cwd(), "plugins", "kilo", "ai-coding-token-optimizer.js")).href);
  // A real project has its tools in node_modules/.bin; npx of a tool that is not there would download it.
  await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
  for (const bin of ["tsc", "eslint", "next"]) await writeFile(join(dir, "node_modules", ".bin", bin), "");
  const hooks = await P({ directory: dir });
  const before = (command, tool = "bash") => hooks["tool.execute.before"]({ tool, sessionID: "s1" }, { args: { command } });
  await assert.rejects(before("npx some-cli-not-installed"), /package download/);
  for (const cmd of ["npm install", "npm i lodash", "npm ci", "pnpm add zod", "yarn install", "bun install", "npm run dev", "pnpm dev", "npm.cmd install"]) {
    await assert.rejects(before(cmd), /Blocked by ai-coding-token-optimizer/, cmd);
  }
  for (const cmd of ["npm run build", "npx next build", "next build", "npx tsc --noEmit", "npx eslint src/pages/Orders.tsx", "git status", "node --test", "npm test", "npm.cmd test", "npm run lint", "npm init -y", "npm info react", "grep -n install README.md"]) {
    await before(cmd); // allowed by default
  }
  await before("npm install", "read"); // non-bash tools are never touched
  await mkdir(join(dir, ".kilo"), { recursive: true });
  await writeFile(join(dir, ".kilo", "allow-install"), "");
  await before("npm install");
  const logText = await readFile(join(dir, ".kilo", "token-optimizer-log.jsonl"), "utf8");
  assert.ok(logText.split("\n").filter(Boolean).every((l) => { const e = JSON.parse(l); return e.kind === "blocked" && !("command" in e); }));
}));

test("v2.4: kilo plugin compacts long output but keeps head, tail and middle errors", () => withProject(async (dir) => {
  const { AiCodingTokenOptimizer: P } = await import(pathToFileURL(join(process.cwd(), "plugins", "kilo", "ai-coding-token-optimizer.js")).href);
  const hooks = await P({ directory: dir });
  const lines = [];
  for (let i = 0; i < 300; i++) lines.push(i === 150 ? "src/pages/Orders.tsx(42,7): error TS2322: Type 'string' is not assignable" : `\u001b[32mline ${i}\u001b[0m`);
  for (let i = 0; i < 50; i++) lines.push("Downloading... 50%");
  const out = { output: lines.join("\n") };
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s1" }, out);
  assert.ok(out.output.length < lines.join("\n").length / 3);
  assert.match(out.output, /^line 0/);
  assert.match(out.output, /error TS2322/);
  assert.match(out.output, /Downloading\.\.\. 50%  \[x50\]/);
  assert.match(out.output, /lines omitted by ai-coding-token-optimizer/);
  assert.doesNotMatch(out.output, /\u001b\[/);
  const short = { output: "ok\nall good" };
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s1" }, short);
  assert.equal(short.output, "ok\nall good");
  const read = { output: lines.join("\n") };
  await hooks["tool.execute.after"]({ tool: "read", sessionID: "s1" }, read);
  assert.equal(read.output, lines.join("\n")); // file reads are never altered
  await writeFile(join(dir, ".kilo", "no-compact"), "");
  const off = { output: lines.join("\n") };
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s1" }, off);
  assert.equal(off.output, lines.join("\n"));
  const { stdout } = await run(["measure", dir]);
  assert.doesNotMatch(stdout, /kilo plugin/); // plugin file not installed in this fixture
}));

test("v2.4: measure suggests ignoring dump folders and reports plugin activity", () => withProject(async (dir) => {
  await mkdir(join(dir, "backups", "x"), { recursive: true });
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "backups", "x", "schema.sql"), "CREATE TABLE t (id int);\n".repeat(20000));
  await writeFile(join(dir, "src", "big.ts"), "export const a = 1;\n".repeat(20000));
  await run(["init", dir, "--with-kilo-plugin"]);
  let r = JSON.parse((await run(["measure", dir, "--json"])).stdout);
  assert.deepEqual(r.ignoreCandidates.map((c) => c.dir), ["backups/"]);
  assert.equal(r.kiloPlugin.installed, true);
  assert.equal(r.kiloPlugin.activity, null);
  await writeFile(join(dir, ".kilocodeignore"), "backups/\n");
  await writeFile(join(dir, ".kilo", "token-optimizer-log.jsonl"), [
    JSON.stringify({ t: 1, kind: "blocked", why: "package install" }),
    JSON.stringify({ t: 2, kind: "compacted", beforeChars: 40000, afterChars: 4000 })
  ].join("\n") + "\n");
  r = JSON.parse((await run(["measure", dir, "--json"])).stdout);
  assert.deepEqual(r.ignoreCandidates, []);
  assert.deepEqual(r.kiloPlugin.activity, { blocked: 1, compacted: 1, charsSaved: 36000, readsWidened: 0, readsDeduped: 0, lockfileReadsBlocked: 0 });
  assert.match((await run(["measure", dir])).stdout, /blocked 1 install\/build\/dev commands; compacted 1 outputs; skipped 0 repeat reads; widened 0 small reads; blocked 0 lock file reads; ~9,000 tokens removed/);
}));

test("v2.4: auth map ignores non-auth 'provider' files; database map lists all tables from types", () => withProject(async (dir) => {
  await files(dir, 230);
  await mkdir(join(dir, "supabase", "functions", "_shared"), { recursive: true });
  await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
  await mkdir(join(dir, "src", "integrations", "supabase"), { recursive: true });
  await mkdir(join(dir, "src", "hooks"), { recursive: true });
  await writeFile(join(dir, "supabase", "functions", "_shared", "ai-provider.ts"), "export {};\n");
  await writeFile(join(dir, "supabase", "functions", "_shared", "domain-provider.ts"), "export {};\n");
  await writeFile(join(dir, "supabase", "migrations", "001.sql"), "select 1;\n");
  await writeFile(join(dir, "src", "hooks", "useAuth.ts"), "export const useAuth = () => null;\n");
  await writeFile(join(dir, "src", "integrations", "supabase", "client.ts"), "import { createClient } from '@supabase/supabase-js'; export const supabase = createClient('', '', { auth: {} });\n");
  const tables = Array.from({ length: 45 }, (_, i) => `      table_${String(i).padStart(2, "0")}: {\n        Row: { id: string; pad: "${"x".repeat(300)}" }\n      }`).join("\n");
  await writeFile(join(dir, "src", "integrations", "supabase", "types.ts"), `export type Database = {\n  public: {\n    Tables: {\n${tables}\n    }\n  }\n}\n`);
  await run(["init", dir]);
  const auth = await readFile(join(dir, "docs", "map", "AUTH.md"), "utf8");
  assert.doesNotMatch(auth, /ai-provider|domain-provider/);
  assert.match(auth, /src\/integrations\/supabase\/client\.ts/);
  const db = await readFile(join(dir, "docs", "map", "DATABASE.md"), "utf8");
  assert.match(db, /Tables\/views \(from types\)/);
  assert.match(db, /table_44/);
}));

test("v2.4: doctor warns when a tracked entry file differs from its committed version", () => withProject(async (dir) => {
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  await writeFile(join(dir, "AGENTS.md"), "# Old rules\n");
  git("add", "AGENTS.md");
  git("commit", "-q", "-m", "x");
  await run(["init", dir]);
  assert.match((await run(["doctor", dir])).stdout, /warning=AGENTS\.md is tracked by git and differs/);
  git("add", "AGENTS.md");
  git("commit", "-q", "-m", "y");
  assert.doesNotMatch((await run(["doctor", dir])).stdout, /warning=/);
}));

test("v2.4: measure --kilo lists and compares sessions from a Kilo database", async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    t.skip("node:sqlite unavailable");
    return;
  }
  await withProject(async (dir) => {
    const dbPath = join(dir, "kilo.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
    db.prepare("INSERT INTO session VALUES (?,?,?,?)").run("ses_A", "before", "E:\\p\\demo-homepage", 1000);
    db.prepare("INSERT INTO session VALUES (?,?,?,?)").run("ses_B", "after", "E:\\p\\demo-homepage", 2000);
    const msg = db.prepare("INSERT INTO message VALUES (?,?,?,?)");
    const part = db.prepare("INSERT INTO part VALUES (?,?,?,?,?)");
    const tokens = (input, read) => ({ input, output: 10, reasoning: 0, cache: { read, write: 0 } });
    msg.run("a1", "ses_A", 1, JSON.stringify({ role: "assistant", time: { created: 1767225600000, completed: 1767225660000 }, tokens: tokens(100, 1000), modelID: "m" }));
    part.run("p1", "a1", "ses_A", 1, JSON.stringify({ type: "step-finish", tokens: tokens(100, 1000) }));
    part.run("p2", "a1", "ses_A", 1, JSON.stringify({ type: "tool", tool: "read", state: { input: { filePath: "E:\\p\\src\\Orders.tsx" }, output: "x".repeat(400) } }));
    part.run("p3", "a1", "ses_A", 1, JSON.stringify({ type: "tool", tool: "read", state: { input: { filePath: "E:\\p\\src\\Orders.tsx" }, output: "x".repeat(400) } }));
    msg.run("b1", "ses_B", 2, JSON.stringify({ role: "assistant", time: { created: 1767225600000, completed: 1767225630000 }, tokens: tokens(50, 400), modelID: "m" }));
    db.close();
    const list = (await run(["measure", "--kilo", "list", "--dir", "demo-homepage", "--db", dbPath])).stdout;
    assert.match(list, /^ses_B .*after\nses_A .*before/m);
    const json = JSON.parse((await run(["measure", "--kilo", "ses_A", "ses_B", "--db", dbPath, "--json"])).stdout);
    assert.equal(json[0].totalTokens, 1110);
    assert.equal(json[0].firstTurnContext, 1100);
    assert.equal(json[0].lastTurnContext, 1100);
    assert.equal(json[0].wallSeconds, 60);
    assert.deepEqual(json[0].tools, { read: { calls: 2, outputEstTokens: 200 } });
    assert.deepEqual(json[0].rereads, [{ file: "E:\\p\\src\\Orders.tsx", times: 2 }]);
    assert.equal(json[1].totalTokens, 460);
    const text = (await run(["measure", "--kilo", "ses_A", "ses_B", "--db", dbPath])).stdout;
    assert.match(text, /total tokens\s+1,110\s+460 -58\.6%/);
    assert.match(text, /re-read files in run 1: src\/Orders\.tsx x2/);
  });
});

test("v2.4.1: migrations and schema folders are never suggested for ignoring", () => withProject(async (dir) => {
  await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
  await mkdir(join(dir, "prisma", "migrations", "001"), { recursive: true });
  await mkdir(join(dir, "dumps"), { recursive: true });
  for (let i = 0; i < 3; i++) await writeFile(join(dir, "supabase", "migrations", `00${i}.sql`), "CREATE TABLE t (id int);\n".repeat(12000));
  await writeFile(join(dir, "prisma", "migrations", "001", "migration.sql"), "CREATE TABLE t (id int);\n".repeat(12000));
  await writeFile(join(dir, "dumps", "prod.sql"), "INSERT INTO t VALUES (1);\n".repeat(12000));
  const r = JSON.parse((await run(["measure", dir, "--json"])).stdout);
  assert.deepEqual(r.ignoreCandidates.map((c) => c.dir), ["dumps/"]);
}));
