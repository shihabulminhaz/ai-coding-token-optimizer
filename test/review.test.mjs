// Regressions for the review findings #4, #7, #8, #9, #10 (2026-11-30).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");
const run = (args) => exec(process.execPath, [cli, ...args]);
async function withProject(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-sol-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("#4 browser-check: a non-zero agent-browser exit with stdout is a failure, not page text", async () => {
  const { runAgentBrowser } = await import(pathToFileURL(join(process.cwd(), "scripts", "browser-check.mjs")).href);
  const failing = async () => {
    const err = new Error("Command failed");
    err.code = 1;
    err.stdout = "partial page text\n";
    err.stderr = "navigation failed: net::ERR_CONNECTION_REFUSED\n";
    throw err;
  };
  await assert.rejects(runAgentBrowser("s", ["read"], 1000, failing), (err) => {
    assert.match(err.message, /agent-browser read failed \(exit 1\)/);
    assert.match(err.message, /ERR_CONNECTION_REFUSED/);
    assert.equal(err.exitCode, 1);
    assert.equal(err.subprocessExit, 1);
    assert.equal(err.stdout, "partial page text");
    return true;
  });
  const ok = async () => ({ stdout: " fine \n" });
  assert.equal(await runAgentBrowser("s", ["read"], 1000, ok), "fine");
});

test("#7 measure: Responses API cached_tokens count as cache read and are excluded from input", () => withProject(async (dir) => {
  const log = { id: "resp_1", usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 100 } };
  await writeFile(join(dir, "r.json"), JSON.stringify(log));
  const r = JSON.parse((await run(["measure", "--session", join(dir, "r.json"), "--json"])).stdout);
  assert.equal(r.inputTokens, 100);
  assert.equal(r.cacheReadTokens, 900);
  assert.equal(r.outputTokens, 100);
  assert.equal(r.totalTokens, 1100);
  // Anthropic-style usage is unchanged: input_tokens already excludes cache.
  const a = { message: { id: "m1", usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 10 } } };
  await writeFile(join(dir, "a.json"), JSON.stringify(a));
  const ra = JSON.parse((await run(["measure", "--session", join(dir, "a.json"), "--json"])).stdout);
  assert.equal(ra.inputTokens, 100);
  assert.equal(ra.cacheReadTokens, 900);
}));

test("#8 measure: model calls, agent steps and records are reported separately", () => withProject(async (dir) => {
  const call = (id) => ({ id, step_id: "step-1", turn_id: "step-1", usage: { input_tokens: 10, output_tokens: 1 } });
  await writeFile(join(dir, "s.jsonl"), [call("c1"), call("c2"), call("c3"), call("c4")].map((x) => JSON.stringify(x)).join("\n"));
  const r = JSON.parse((await run(["measure", "--session", join(dir, "s.jsonl"), "--json"])).stdout);
  assert.equal(r.modelCalls, 4);
  assert.equal(r.agentSteps, 1);
  assert.equal(r.usageRecords, 4);
  assert.equal(r.userTurns, null, "no user-turn ids in this log: reported as unknown, not inferred");
  assert.equal("turns" in r, false, "the ambiguous 'turns' unit is gone");
  const text = (await run(["measure", "--session", join(dir, "s.jsonl")])).stdout;
  assert.match(text, /model calls\s+4/);
  assert.match(text, /agent steps\s+1/);
  assert.doesNotMatch(text, /^turns/m);
}));

test("#8 kilo-usage: assistant records, model calls (step-finish) and user turns are separate", async (t) => {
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
    db.prepare("INSERT INTO session VALUES (?,?,?,?)").run("ses_A", "a", "E:\\p", 1000);
    const msg = db.prepare("INSERT INTO message VALUES (?,?,?,?)");
    const part = db.prepare("INSERT INTO part VALUES (?,?,?,?,?)");
    const tk = { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };
    msg.run("u1", "ses_A", 1, JSON.stringify({ role: "user", time: { created: 1 } }));
    msg.run("a1", "ses_A", 2, JSON.stringify({ role: "assistant", time: { created: 2 }, tokens: tk, modelID: "m" }));
    for (const id of ["p1", "p2", "p3"]) part.run(id, "a1", "ses_A", 2, JSON.stringify({ type: "step-finish", tokens: tk }));
    db.close();
    const [r] = JSON.parse((await run(["measure", "--kilo", "ses_A", "--db", dbPath, "--json"])).stdout);
    assert.equal(r.assistantRecords, 1);
    assert.equal(r.modelCalls, 3);
    assert.equal(r.userTurns, 1);
    assert.equal("turns" in r, false);
  });
});

test("#9 init: CLAUDE.md + GEMINI.md without AGENTS.md -> Gemini points at CLAUDE.md, not a missing AGENTS.md", () => withProject(async (dir) => {
  await writeFile(join(dir, "CLAUDE.md"), "# Claude notes\n");
  await writeFile(join(dir, "GEMINI.md"), "# Gemini notes\n");
  await run(["init", dir]);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  const gemini = await readFile(join(dir, "GEMINI.md"), "utf8");
  assert.match(gemini, /See CLAUDE\.md for the canonical optimizer rules/);
  assert.doesNotMatch(gemini, /AGENTS\.md/);
  assert.match(await readFile(join(dir, "CLAUDE.md"), "utf8"), /# Claude notes/);
}));

test("#9 init: entry-file matrix never leaves a pointer to a file that does not exist", async () => {
  const combos = [["AGENTS.md"], ["CLAUDE.md"], ["GEMINI.md"], ["AGENTS.md", "CLAUDE.md"], ["AGENTS.md", "GEMINI.md"], ["CLAUDE.md", "GEMINI.md"], ["AGENTS.md", "CLAUDE.md", "GEMINI.md"], []];
  for (const combo of combos) {
    await withProject(async (dir) => {
      for (const f of combo) await writeFile(join(dir, f), `# ${f}\n`);
      await run(["init", dir]);
      for (const f of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
        if (!existsSync(join(dir, f))) continue;
        const m = (await readFile(join(dir, f), "utf8")).match(/See (\S+\.md) for the canonical optimizer rules/);
        if (m) assert.ok(existsSync(join(dir, m[1])), `${combo.join("+") || "none"}: ${f} points to missing ${m[1]}`);
      }
    });
  }
});

test("#10 route map: root app/page and app/route, route groups and parallel slots are normalized", () => withProject(async (dir) => {
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "d", dependencies: { next: "15.0.0", react: "19.0.0" } }));
  await mkdir(join(dir, "lib"));
  for (let i = 0; i < 520; i++) await writeFile(join(dir, "lib", `f${i}.ts`), "export {};\n");
  const files = [
    "app/page.tsx", "app/route.js", "app/(shop)/cart/page.tsx", "app/(shop)/checkout/page.js",
    "app/@modal/login/page.tsx", "app/blog/[slug]/page.jsx", "app/docs/[...path]/page.tsx",
    "app/api/orders/route.ts", "app/api/health/route.js", "app/about/page.ts", "app/contact/page.tsx"
  ];
  for (const f of files) {
    await mkdir(join(dir, ...f.split("/").slice(0, -1)), { recursive: true });
    await writeFile(join(dir, ...f.split("/")), "export default function P() { return null; }\n");
  }
  await run(["init", dir]);
  const routes = await readFile(join(dir, "docs", "map", "ROUTES.md"), "utf8");
  const has = (route, file) => assert.ok(routes.includes(`\`${route}\``) && routes.includes(file), `missing ${route} <- ${file}\n${routes}`);
  has("/", "app/page.tsx");
  has("/ (route)", "app/route.js");
  has("/cart", "app/(shop)/cart/page.tsx");
  has("/checkout", "app/(shop)/checkout/page.js");
  has("/login", "app/@modal/login/page.tsx");
  has("/blog/:slug", "app/blog/[slug]/page.jsx");
  has("/docs/*", "app/docs/[...path]/page.tsx");
  has("/api/orders (route)", "app/api/orders/route.ts");
  has("/about", "app/about/page.ts");
  assert.doesNotMatch(routes, /`\/\(shop\)/);
  assert.doesNotMatch(routes, /`\/@modal/);
  assert.doesNotMatch(routes, /`\/page\.tsx`/);
}));
