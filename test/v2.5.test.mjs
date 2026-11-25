import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");
const pluginUrl = pathToFileURL(join(process.cwd(), "plugins", "kilo", "ai-coding-token-optimizer.js")).href;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-25-"));
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "src", "Orders.tsx"), Array.from({ length: 3000 }, (_, i) => `const line${i} = ${i};`).join("\n"));
  await writeFile(join(dir, "package-lock.json"), "{}");
  const { AiCodingTokenOptimizer } = await import(pluginUrl);
  const hooks = await AiCodingTokenOptimizer({ directory: dir });
  let n = 0;
  // Simulates the agent: before hook (may mutate args or throw), "tool" output, after hook (may mutate output).
  const call = async (tool, args, session = "s1", body) => {
    const callID = `c${++n}`;
    const out = { args: { ...args } };
    await hooks["tool.execute.before"]({ tool, sessionID: session, callID }, out);
    const res = { title: "", metadata: {}, output: body ?? `TEXT ${JSON.stringify(out.args)}\n${"x".repeat(3000)}` };
    await hooks["tool.execute.after"]({ tool, sessionID: session, callID }, res);
    return { args: out.args, output: res.output };
  };
  const log = async () => (await readFile(join(dir, ".kilo", "token-optimizer-log.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { dir, hooks, call, log, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("v2.5: small read ranges are widened to 250 lines; normal and whole-file reads are untouched", async () => {
  const t = await setup();
  try {
    assert.equal((await t.call("read", { filePath: "src/Orders.tsx", offset: 100, limit: 80 })).args.limit, 250);
    assert.equal((await t.call("read", { filePath: "src/Orders.tsx", offset: 1000, limit: 400 })).args.limit, 400);
    assert.equal((await t.call("read", { filePath: "src/Orders.tsx" })).args.limit, undefined);
    assert.equal((await t.log()).filter((e) => e.kind === "read-widened").length, 1);
  } finally {
    await t.cleanup();
  }
});

test("v2.5: an unchanged repeat read gets a short note, and asking again returns the full text", async () => {
  const t = await setup();
  try {
    const first = await t.call("read", { filePath: "src/Orders.tsx", offset: 0, limit: 400 });
    assert.match(first.output, /^TEXT/);
    const inside = await t.call("read", { filePath: "src/Orders.tsx", offset: 100, limit: 250 }); // contained in 0-400
    assert.match(inside.output, /unchanged since you read them a few steps ago/);
    const again = await t.call("read", { filePath: "src/Orders.tsx", offset: 100, limit: 250 });
    assert.match(again.output, /^TEXT/, "same range right after the note must return full text");
    const outside = await t.call("read", { filePath: "src/Orders.tsx", offset: 900, limit: 250 });
    assert.match(outside.output, /^TEXT/);
    const deduped = (await t.log()).filter((e) => e.kind === "read-deduped");
    assert.equal(deduped.length, 1);
    assert.ok(deduped[0].beforeChars > deduped[0].afterChars);
    assert.ok(!JSON.stringify(await t.log()).includes("Orders"), "log holds numbers only, no paths");
  } finally {
    await t.cleanup();
  }
});

test("v2.5: no dedupe after the file changes, after many tool calls, across sessions, or after compaction", async () => {
  const t = await setup();
  try {
    const r = { filePath: "src/Orders.tsx", offset: 0, limit: 300 };
    await t.call("read", r);
    const later = new Date(Date.now() + 5000);
    await utimes(join(t.dir, "src", "Orders.tsx"), later, later); // edited
    assert.match((await t.call("read", r)).output, /^TEXT/);
    for (let i = 0; i < 13; i++) await t.call("grep", { pattern: "x" });
    assert.match((await t.call("read", r)).output, /^TEXT/, "older than the recent-calls window: may be pruned, so send it");
    await t.call("read", r, "s2");
    assert.match((await t.call("read", r, "s3")).output, /^TEXT/, "other session");
    assert.match((await t.call("read", r, "s2")).output, /unchanged/);
    await t.call("read", r, "s4");
    await t.hooks.event({ event: { type: "session.compacted", properties: { sessionID: "s4" } } });
    assert.match((await t.call("read", r, "s4")).output, /^TEXT/, "compaction forgets earlier reads");
  } finally {
    await t.cleanup();
  }
});

test("v2.5: whole lock file reads are refused; ranged reads and other files pass; kill switch disables the guard", async () => {
  const t = await setup();
  try {
    await assert.rejects(t.call("read", { filePath: "package-lock.json" }), /lock files are huge/);
    await assert.rejects(t.call("read", { filePath: "E:\\proj\\pnpm-lock.yaml" }), /lock files are huge/);
    await t.call("read", { filePath: "package-lock.json", offset: 0, limit: 300 });
    await t.call("read", { filePath: "src/package-lock.json.md" }); // not a lock file
    await mkdir(join(t.dir, ".kilo"), { recursive: true });
    await writeFile(join(t.dir, ".kilo", "no-read-guard"), "");
    await t.call("read", { filePath: "package-lock.json" });
    const small = await t.call("read", { filePath: "src/Orders.tsx", offset: 0, limit: 50 });
    assert.equal(small.args.limit, 50);
    assert.equal((await t.log()).filter((e) => e.kind === "lockfile-read-blocked").length, 2);
  } finally {
    await t.cleanup();
  }
});

test("v2.5: bash guard and compaction still work alongside the read guard", async () => {
  const t = await setup();
  try {
    await assert.rejects(t.call("bash", { command: "npm install" }), /Blocked by ai-coding-token-optimizer/);
    const long = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    assert.match((await t.call("bash", { command: "git ls-files" }, "s1", long)).output, /lines omitted/);
    const { stdout } = await exec(process.execPath, [cli, "measure", t.dir, "--json"]);
    const a = JSON.parse(stdout).kiloPlugin.activity;
    assert.equal(a.blocked, 1);
    assert.equal(a.compacted, 1);
  } finally {
    await t.cleanup();
  }
});

test("v2.5: tiny repeat reads are sent as-is (the note would not be shorter)", async () => {
  const t = await setup();
  try {
    const r = { filePath: "src/Orders.tsx", offset: 0, limit: 300 };
    await t.call("read", r, "s1", "short");
    assert.equal((await t.call("read", r, "s1", "short")).output, "short");
  } finally {
    await t.cleanup();
  }
});
