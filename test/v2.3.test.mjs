import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");
const run = (args) => exec(process.execPath, [cli, ...args]);
const tempProject = () => mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-23-"));
async function withProject(fn) {
  const dir = await tempProject();
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const SPEED = "docs/map/rules/parallel-worktrees.md";

test("v2.3: default init installs no optional rules and no pointer lines", () => withProject(async (dir) => {
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await run(["init", dir]);
  assert.equal(existsSync(join(dir, "docs", "map", "rules")), false);
  const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
  assert.doesNotMatch(agents, /parallel-worktrees|On-demand rules/);
}));

test("v2.3: --with-speed copies the rule, adds one pointer, and persists across re-runs", () => withProject(async (dir) => {
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await run(["init", dir, "--with-speed"]);
  assert.equal(await readFile(join(dir, SPEED), "utf8"), await readFile(join(process.cwd(), "rules", "optional", "parallel-worktrees.md"), "utf8"));
  await run(["init", dir]); // flag omitted: option must stick
  const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
  assert.equal(agents.match(/parallel-worktrees\.md/g).length, 1);
  assert.equal(agents.match(/ai-coding-token-optimizer:start/g).length, 1);
  const manifest = JSON.parse(await readFile(join(dir, ".ai-coding-token-optimizer.json"), "utf8"));
  assert.equal(manifest.options.speed, true);
  assert.equal(manifest.options.rules, false);
  assert.ok(manifest.managed.includes(SPEED));
  const { stdout } = await run(["doctor", dir]);
  assert.match(stdout, /status=installed/);
  assert.match(stdout, /missing=0/);
}));

test("v2.3: enabling --with-speed later updates an existing user AGENTS.md block in place", () => withProject(async (dir) => {
  await writeFile(join(dir, "AGENTS.md"), "# My rules\nKeep this.\n");
  await run(["init", dir]);
  await run(["init", dir, "--with-speed", "--with-rules"]);
  const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
  assert.match(agents, /# My rules\nKeep this\./);
  assert.equal(agents.match(/ai-coding-token-optimizer:start/g).length, 1);
  assert.match(agents, /parallel-worktrees\.md/);
  assert.match(agents, /On-demand rules/);
  for (const f of ["large-file-guard.md", "terminal-output.md", "duplicate-read.md", "context-checkpoint.md"]) {
    assert.ok(existsSync(join(dir, "docs", "map", "rules", f)), f);
  }
  assert.ok(Buffer.byteLength(agents) < 4096);
}));

test("v2.3: uninstall removes opt-in rules and restores the user's entry file", () => withProject(async (dir) => {
  const original = "# My rules\nKeep this.\n";
  await writeFile(join(dir, "AGENTS.md"), original);
  await run(["init", dir, "--with-speed"]);
  await run(["uninstall", dir, "--yes"]);
  assert.equal(existsSync(join(dir, SPEED)), false);
  assert.equal(await readFile(join(dir, "AGENTS.md"), "utf8"), original);
}));

test("v2.3: uninstall deletes an installer-created AGENTS.md even after the block was refreshed", () => withProject(async (dir) => {
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await run(["init", dir]);
  await run(["init", dir, "--with-speed"]);
  await run(["uninstall", dir, "--yes"]);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
}));

test("v2.3: a user-edited rule file is preserved on re-init", () => withProject(async (dir) => {
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await run(["init", dir, "--with-speed"]);
  await writeFile(join(dir, SPEED), "my own version\n");
  await run(["init", dir, "--with-speed"]);
  assert.equal(await readFile(join(dir, SPEED), "utf8"), "my own version\n");
}));

test("v2.3: --with-speed --dry-run changes nothing", () => withProject(async (dir) => {
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await run(["init", dir, "--with-speed", "--dry-run"]);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  assert.equal(existsSync(join(dir, "docs")), false);
}));

test("v2.3: measure reports static estimate, large files, and skips secrets", () => withProject(async (dir) => {
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "AGENTS.md"), "x".repeat(400));
  await writeFile(join(dir, "src", "big.js"), Array.from({ length: 600 }, (_, i) => `export const value${i} = ${i};`).join("\n"));
  await writeFile(join(dir, "src", "small.js"), "export const a = 1;\n");
  await writeFile(join(dir, ".env"), "SECRET=" + "s".repeat(50000));
  const { stdout } = await run(["measure", dir, "--json"]);
  const r = JSON.parse(stdout);
  assert.equal(r.alwaysLoadedEstTokens, 100);
  assert.equal(r.source.files, 3); // AGENTS.md + 2 source files; .env excluded
  assert.equal(r.largeFiles.count, 1);
  assert.equal(r.largeFiles.top[0].file, "src/big.js");
  assert.ok(r.largeFiles.focusedReadEstTokens < r.largeFiles.wholeReadEstTokens);
  assert.ok(r.source.estTokens < 10000);
  const text = (await run(["measure", dir])).stdout;
  assert.match(text, /not a measured saving/);
}));

test("v2.3: measure --session sums usage, dedupes repeated message ids, and compares", () => withProject(async (dir) => {
  const before = [
    { timestamp: "2026-01-01T00:00:00Z", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 } } },
    { timestamp: "2026-01-01T00:00:01Z", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 } } },
    { timestamp: "2026-01-01T00:10:00Z", message: { id: "m2", usage: { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 2600 } } },
    { type: "user", message: { content: "usage: ignore this text" } }
  ].map((x) => JSON.stringify(x)).join("\n") + "\nnot json\n";
  // OpenAI-style single JSON document; prompt_tokens includes cached tokens.
  const after = JSON.stringify({ responses: [{ id: "r1", usage: { prompt_tokens: 1500, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 1000 } } }] });
  await writeFile(join(dir, "before.jsonl"), before);
  await writeFile(join(dir, "after.json"), after);
  const b = JSON.parse((await run(["measure", "--session", join(dir, "before.jsonl"), "--json"])).stdout);
  assert.deepEqual(b, { usageRecords: 2, modelCalls: 2, agentSteps: null, assistantRecords: null, userTurns: null, inputTokens: 110, cacheReadTokens: 3600, cacheWriteTokens: 200, outputTokens: 90, totalTokens: 4000, wallSeconds: 600, tokensPerRecord: 2000, tokensPerModelCall: 2000 });
  const c = JSON.parse((await run(["measure", `--session=${join(dir, "before.jsonl")}`, "--compare", join(dir, "after.json"), "--json"])).stdout);
  assert.equal(c.after.totalTokens, 2000);
  assert.equal(c.after.inputTokens, 500);
  assert.equal(c.after.wallSeconds, null);
  const text = (await run(["measure", "--session", join(dir, "before.jsonl"), "--compare", join(dir, "after.json")])).stdout;
  assert.match(text, /total tokens\s+4,000 ->\s+2,000\s+-50\.0%/);
}));

test("v2.3: measure --session fails clearly on missing or usage-free logs", () => withProject(async (dir) => {
  await writeFile(join(dir, "empty.jsonl"), JSON.stringify({ hello: 1 }) + "\n");
  await assert.rejects(run(["measure", "--session", join(dir, "nope.jsonl")]), /Session log not found/);
  await assert.rejects(run(["measure", "--session", join(dir, "empty.jsonl")]), /No token usage records/);
  await assert.rejects(run(["measure", "--session"]), /needs a file path/);
  await assert.rejects(run(["measure", "--compare", join(dir, "empty.jsonl")]), /--compare requires --session/);
}));

test("v2.3: a value flag's argument is never mistaken for the target path", () => withProject(async (dir) => {
  await writeFile(join(dir, "s.jsonl"), JSON.stringify({ message: { id: "a", usage: { input_tokens: 1, output_tokens: 1 } } }) + "\n");
  const { stdout } = await run(["measure", "--session", join(dir, "s.jsonl")]);
  assert.match(stdout, /total tokens\s+2/);
}));

test("v2.3: uninstall removes emptied directories but keeps ones holding user files", () => withProject(async (dir) => {
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await run(["init", dir, "--with-speed"]);
  await run(["uninstall", dir, "--yes"]);
  assert.equal(existsSync(join(dir, "docs")), false);
  await run(["init", dir, "--with-speed"]);
  await writeFile(join(dir, "docs", "map", "mine.md"), "keep\n");
  await run(["uninstall", dir, "--yes"]);
  assert.equal(existsSync(join(dir, "docs", "map", "rules")), false);
  assert.equal(await readFile(join(dir, "docs", "map", "mine.md"), "utf8"), "keep\n");
}));

test("v2.3: init with options is idempotent and doctor reports no drift", () => withProject(async (dir) => {
  await mkdir(join(dir, "src"));
  for (let i = 0; i < 520; i++) await writeFile(join(dir, "src", `f${i}.ts`), "export {};\n");
  await run(["init", dir, "--with-speed", "--with-rules"]);
  const first = await readFile(join(dir, "docs", "map", "PRODUCT.md"), "utf8");
  const firstManifest = await readFile(join(dir, ".ai-coding-token-optimizer.json"), "utf8");
  assert.match((await run(["doctor", dir])).stdout, /profile_drift=false/);
  const { stdout } = await run(["init", dir]);
  assert.doesNotMatch(stdout, /Updated|Created/);
  assert.equal(await readFile(join(dir, "docs", "map", "PRODUCT.md"), "utf8"), first);
  assert.equal(await readFile(join(dir, ".ai-coding-token-optimizer.json"), "utf8"), firstManifest);
}));

test("v2.3.1: measure --session reads Kilo/OpenCode export tokens without double counting step parts", () => withProject(async (dir) => {
  const msg = (id, created, completed, tokens) => ({
    info: { id, role: "assistant", time: { created, completed }, tokens },
    parts: [{ type: "step-finish", tokens }, { type: "text", text: "tokens: ignore me" }]
  });
  const exp = {
    info: { id: "ses_1", title: "demo", time: { created: 1767225600000, updated: 1767226200000 } },
    messages: [
      { info: { id: "u1", role: "user", time: { created: 1767225600000 } }, parts: [{ type: "text", text: "do it" }] },
      msg("a1", 1767225601000, 1767225660000, { input: 100, output: 40, reasoning: 10, cache: { read: 1000, write: 200 } }),
      msg("a2", 1767225700000, 1767226200000, { input: 50, output: 0, reasoning: 0, cache: { read: 2600, write: 0 } })
    ]
  };
  await writeFile(join(dir, "kilo.json"), JSON.stringify(exp));
  const r = JSON.parse((await run(["measure", "--session", join(dir, "kilo.json"), "--json"])).stdout);
  assert.deepEqual(r, { usageRecords: 2, modelCalls: 2, agentSteps: null, assistantRecords: 2, userTurns: 1, inputTokens: 150, cacheReadTokens: 3600, cacheWriteTokens: 200, outputTokens: 50, totalTokens: 4000, wallSeconds: 600, tokensPerRecord: 2000, tokensPerModelCall: 2000 });
}));
