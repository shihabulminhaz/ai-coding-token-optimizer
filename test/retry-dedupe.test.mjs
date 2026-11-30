import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const { createPlugin } = await import(pathToFileURL(join(process.cwd(), "plugins", "opencode-v2", "server.js")).href);

test("retry dedupe: identical failing rerun with no file change returns a note; escape, edit and new output return full text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atco-retry-"));
  try {
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "ignore" });
    git("init", "-q");
    await writeFile(join(dir, "a.js"), "export const x = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const hooks = {};
    await createPlugin().setup({ location: { directory: dir }, options: { dedupeRepeatedFailures: true, compact: false }, tool: { hook: async (n, cb) => ((hooks[n] = cb), {}) } });
    let n = 0;
    const run = async (text, exit = 1, command = "node --test") => {
      const id = `c${++n}`;
      await hooks["execute.before"]({ tool: "shell", sessionID: "s", id, input: { command } });
      const after = { tool: "shell", sessionID: "s", id, input: { command }, status: "completed", result: { output: { output: text, exitCode: exit }, content: [{ type: "text", text }] } };
      await hooks["execute.after"](after);
      return after.result.content[0].text;
    };
    const fail = "not ok 1 - rejects expired token (2.31ms)\n" + "x".repeat(800);
    assert.equal(await run(fail), fail, "first failure: full");
    assert.match(await run(fail.replace("2.31ms", "1.07ms")), /Same failure as shell call #1/, "same failure, only timing differs: note");
    assert.equal(await run(fail), fail, "asking again right after the note: full");
    await writeFile(join(dir, "a.js"), "export const x = 2;\n");
    assert.equal(await run(fail), fail, "a file changed: full");
    assert.match(await run(fail), /Same failure/, "unchanged again: note");
    assert.equal(await run(fail + "\nnew line"), fail + "\nnew line", "different output: full");
    assert.equal(await run("ok " + "y".repeat(800), 0), "ok " + "y".repeat(800), "success: full, and clears memory");
    assert.equal(await run(fail), fail, "failure after a success: full");
    assert.equal(await run(fail, 1, "npm test"), fail, "other command: full");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retry dedupe is off by default", async () => {
  const hooks = {};
  await createPlugin().setup({ location: { directory: process.cwd() }, options: { compact: false }, tool: { hook: async (n, cb) => ((hooks[n] = cb), {}) } });
  const text = "FAIL " + "z".repeat(900);
  for (const id of ["a", "b"]) {
    const after = { tool: "shell", sessionID: "s", id, input: { command: "x" }, status: "completed", result: { output: { output: text, exitCode: 1 }, content: [{ type: "text", text }] } };
    await hooks["execute.before"]({ tool: "shell", sessionID: "s", id, input: { command: "x" } });
    await hooks["execute.after"](after);
    assert.equal(after.result.content[0].text, text);
  }
});
