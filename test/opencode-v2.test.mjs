import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync as existsSyncSafe } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const base = join(process.cwd(), "plugins", "opencode-v2");
const core = await import(pathToFileURL(join(base, "core.js")).href);
const { createPlugin } = await import(pathToFileURL(join(base, "server.js")).href);

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "atco-oc2-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Minimal fake of the OpenCode 2.x plugin context: records hooks so tests can fire them.
async function load(dir, options = {}) {
  const hooks = {};
  const ctx = {
    location: { directory: dir },
    options,
    tool: { hook: async (name, cb) => ((hooks[name] = cb), { dispose: async () => {} }) },
    shell: { hook: async () => ({ dispose: async () => {} }) }
  };
  await createPlugin().setup(ctx);
  let n = 0;
  const call = async (tool, input, text) => {
    const id = `c${++n}`;
    const before = { tool, sessionID: "s1", agent: "developer", messageID: "m1", id, input };
    await hooks["execute.before"](before);
    const after = { ...before, input: before.input, status: "completed", result: { output: { output: text }, content: [{ type: "text", text }], metadata: {} } };
    await hooks["execute.after"](after);
    return { before, after, text: after.result.content[0].text };
  };
  return { hooks, call };
}

test("oc2: plugin shape is { id, setup } as default export", async () => {
  const mod = await import(pathToFileURL(join(base, "server.js")).href);
  assert.equal(mod.default.id, "ai-coding-token-optimizer");
  assert.equal(typeof mod.default.setup, "function");
});

test("oc2: blocks package installs and downloads, allows normal commands", () => withDir(async (dir) => {
  const r = (c) => core.blockedReason(c, { cwd: dir });
  for (const c of [
    "npm install", "npm ci --dry-run", "pnpm add zod", "yarn add -D vitest", "bun i", "npm.cmd i lodash",
    "pip install requests", "python -m pip install x", "uv add httpx", "winget install Git.Git",
    "choco install nodejs", "Install-Module PSReadLine", "npx --yes cowsay hi", "npx create-next-app@latest app",
    "npx some-tool-not-installed", "pnpm dlx shadcn add button", "bunx prettier .", "cd web && npm install"
  ]) assert.ok(r(c), `should block: ${c}`);
  for (const c of [
    "npm test", "npm run lint", "npm run build", "node gen.js", "git status",
    'git commit -m "remove npm install step"', "echo npm install", "Get-ChildItem", "npx --no-install tsc"
  ]) assert.equal(r(c), null, `should allow: ${c}`);
}));

test("oc2: npx of a locally installed bin is allowed", () => withDir(async (dir) => {
  await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
  await writeFile(join(dir, "node_modules", ".bin", "tsc.cmd"), "");
  const sub = join(dir, "packages", "a");
  await mkdir(sub, { recursive: true });
  assert.equal(core.blockedReason("npx tsc --noEmit", { cwd: sub }), null);
  assert.ok(core.blockedReason("npx eslint .", { cwd: sub }));
  // bin only inside a sub-package: found after `cd`, not from the root
  await mkdir(join(sub, "node_modules", ".bin"), { recursive: true });
  await writeFile(join(sub, "node_modules", ".bin", "next"), "");
  assert.ok(core.blockedReason("npx next lint", { cwd: dir }));
  assert.equal(core.blockedReason("cd packages/a && npx next lint", { cwd: dir }), null);
  assert.equal(core.blockedReason("Set-Location packages/a; npx next lint", { cwd: dir }), null);
  if (process.platform === "win32") assert.equal(core.blockedReason("Set-Location packages\\a; npx next lint", { cwd: dir }), null);
}));

test("oc2: dev servers blocked, builds only with blockBuild", () => {
  assert.match(core.blockedReason("npm run dev"), /dev server/);
  assert.match(core.blockedReason("next dev"), /dev server/);
  assert.equal(core.blockedReason("npm run build"), null);
  assert.match(core.blockedReason("npm run build", { blockBuild: true }), /full build/);
});

test("oc2: compact keeps head + tail + error lines and a line count", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  lines[150] = "src/a.ts:10:5 error TS2322 bad type";
  const out = core.compact(lines.join("\n"));
  assert.ok(out.includes("line 0") && out.includes("line 24") && out.includes("line 299"));
  assert.ok(!out.includes("line 100\n"));
  assert.ok(out.includes("TS2322"));
  assert.match(out, /of 300 lines omitted/);
  assert.equal(core.compact("short\noutput"), "short\noutput");
  const custom = core.compact(lines.join("\n"), { maxLines: 10, head: 2, tail: 2 });
  assert.ok(custom.split("\n").length < 10);
});

test("oc2: compact collapses repeats and strips ANSI; maxChars caps few long lines", () => {
  const out = core.compact(Array(50).fill("\u001b[32mok\u001b[0m").join("\n") + "\nend");
  assert.equal(out, "ok  [x50]\nend");
  const long = core.compact("x".repeat(100000), { maxChars: 2000 });
  assert.ok(long.length < 2500 && /characters omitted/.test(long));
});

test("oc2: settings reads numbers/booleans and ignores unknown keys", () => {
  const s = core.settings({ maxLines: "40", blockBuild: true, evil: 1, head: -3 });
  assert.equal(s.maxLines, 40);
  assert.equal(s.blockBuild, true);
  assert.equal(s.head, core.DEFAULTS.head);
  assert.ok(!("evil" in s));
});

test("oc2 hooks: shell install throws with reason; allow-install flag lifts it", () => withDir(async (dir) => {
  const { call } = await load(dir);
  await assert.rejects(call("shell", { command: "npm install left-pad" }, ""), /Blocked by ai-coding-token-optimizer \(package install\)/);
  await mkdir(join(dir, ".opencode"), { recursive: true });
  await writeFile(join(dir, ".opencode", "allow-install"), "");
  await call("shell", { command: "npm install left-pad" }, "ok");
}));

test("oc2 hooks: long shell output trimmed in content and output; options respected", () => withDir(async (dir) => {
  const long = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
  const { call } = await load(dir, { maxLines: 20, head: 5, tail: 5 });
  const { after, text } = await call("shell", { command: "node gen.js" }, long);
  assert.match(text, /of 300 lines omitted/);
  assert.ok(text.split("\n").length <= 12);
  assert.equal(after.result.output.output, text);
  const other = await call("grep", { pattern: "x" }, long);
  assert.equal(other.text, long, "300 lines is within otherMaxLines");
  const edit = await call("edit", { path: "a" }, long);
  assert.equal(edit.text, long);
}));

test("oc2 hooks: read guard widens tiny ranges, refuses lock files, dedupes repeats", () => withDir(async (dir) => {
  const file = join(dir, "big.txt");
  await writeFile(file, "x".repeat(5000));
  const { call } = await load(dir);
  const first = await call("read", { path: file, offset: 1, limit: 20 }, "x".repeat(3000));
  assert.equal(first.before.input.limit, 250);
  assert.equal(first.text.length, 3000);
  const second = await call("read", { path: file, offset: 1, limit: 20 }, "x".repeat(3000));
  assert.match(second.text, /unchanged since you read it/);
  const third = await call("read", { path: file, offset: 1, limit: 20 }, "x".repeat(3000));
  assert.equal(third.text.length, 3000, "asking again returns the full text");
  await assert.rejects(call("read", { path: join(dir, "package-lock.json") }, ""), /lock files/);
}));

test("oc2 hooks: readMaxLines caps reads without a limit, keeps explicit limits", () => withDir(async (dir) => {
  const file = join(dir, "f.txt");
  await writeFile(file, "x");
  const { call } = await load(dir, { readMaxLines: 500 });
  assert.equal((await call("read", { path: file }, "x")).before.input.limit, 500);
  assert.equal((await call("read", { path: file, offset: 900, limit: 1200 }, "x")).before.input.limit, 1200);
  const off = await load(dir);
  assert.equal((await off.call("read", { path: file }, "x")).before.input.limit, undefined);
}));

test("oc2: psFix rewrites piped Unix filters for PowerShell only where safe", () => {
  assert.equal(core.psFix("npm test 2>&1 | tail -n 60"), "npm test 2>&1 | Select-Object -Last 60");
  assert.equal(core.psFix("git log | head -5"), "git log | Select-Object -First 5");
  assert.equal(core.psFix("x | tail"), "x | Select-Object -Last 10");
  assert.equal(core.psFix('npx tsc | grep -i "error TS"'), 'npx tsc | Select-String -Pattern "error TS"');
  assert.equal(core.psFix("cat a | grep -v foo"), "cat a | Select-String -Pattern foo -CaseSensitive -NotMatch");
  assert.equal(core.psFix("ls | wc -l"), "ls | Measure-Object -Line | Select-Object -ExpandProperty Lines");
  for (const c of ["bash -c 'node gen.js | tail -n 3'", "wsl -- ls | head -2", "git grep foo", "rg tail src", "echo head", "Get-Content a -Tail 5"]) assert.equal(core.psFix(c), c);
});

test("oc2 hooks: shell create.before is rewritten only on PowerShell", async () => {
  let hook;
  const ctx = {
    location: { directory: process.cwd() },
    options: {},
    tool: { hook: async () => ({}) },
    shell: { hook: async (name, cb) => ((hook = cb), {}) }
  };
  await createPlugin().setup(ctx);
  const ps = { command: "node gen.js | tail -n 5", shell: "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.EXE" };
  await hook(ps);
  assert.equal(ps.command, "node gen.js | Select-Object -Last 5");
  const sh = { command: "node gen.js | tail -n 5", shell: "/bin/bash" };
  await hook(sh);
  assert.equal(sh.command, "node gen.js | tail -n 5");
});

test("oc2: dropTools removes matching tools but never core tools", async () => {
  const ids = ["read", "edit", "write", "shell", "grep", "browser_click", "browser_snapshot", "question", "subagent", "webfetch"];
  const left = new Set(ids);
  const ctx = {
    location: { directory: process.cwd() },
    options: { dropTools: ["browser_*", "question", "SubAgent", "shell", "read"] },
    tool: {
      hook: async () => ({ dispose: async () => {} }),
      transform: async (cb) => (cb({ list: () => [...left].map((id) => ({ id })), remove: (id) => left.delete(id) }), { dispose: async () => {} })
    }
  };
  await createPlugin().setup(ctx);
  assert.deepEqual([...left].sort(), ["edit", "grep", "read", "shell", "webfetch", "write"]);
  assert.equal(core.toolMatcher([]), null);
  assert.ok(core.toolMatcher(["opencode_*"])("opencode_session_move"));
  assert.ok(!core.toolMatcher(["opencode_*"])("xopencode_a"));
});

test("oc2 hooks: activity log only when an absolute logFile is given, numbers only", () => withDir(async (dir) => {
  const logFile = join(dir, "logs", "opt.jsonl");
  const { call } = await load(dir, { logFile });
  await assert.rejects(call("shell", { command: "pip install secret-pkg" }, ""));
  const { readFile } = await import("node:fs/promises");
  const log = await readFile(logFile, "utf8");
  assert.match(log, /"kind":"blocked"/);
  assert.ok(!log.includes("secret-pkg"));
}));

test("oc2: quoted text and here-strings are not treated as commands", () => {
  const r = (c) => core.blockedReason(c, { cwd: process.cwd() });
  assert.equal(r('Select-String -Path ci.yml -Pattern "node --test|npm ci|MYAPP_"'), null);
  assert.equal(r(`node -e "console.log('npm install foo')"`), null);
  assert.equal(r("$x = @'\nnpm install foo\n'@; Write-Output $x"), null);
  assert.equal(r('(Get-Content a.ts -Raw).Replace("npx foo", "bar")'), null);
  assert.ok(r('cd "E:\some dir"; npm ci'));
  const quoted = resolve(tmpdir(), "a b");
  assert.equal(core.commandDir(`cd "${quoted}"; npx tsc`, process.cwd()), quoted);
});

test("oc2: ensureNodeModules links main's node_modules into a worktree with the same lockfile", () => withDir(async (dir) => {
  const { execFileSync } = await import("node:child_process");
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  const main = join(dir, "main");
  await mkdir(join(main, "node_modules", ".bin"), { recursive: true });
  await writeFile(join(main, "node_modules", ".bin", "tsc.cmd"), "");
  await writeFile(join(main, "package.json"), "{}");
  await writeFile(join(main, "package-lock.json"), '{"v":1}');
  await writeFile(join(main, ".gitignore"), "node_modules\n");
  execFileSync("git", ["init", "-q"], { cwd: main });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: main });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"], { cwd: main });
  execFileSync("git", ["worktree", "add", "-q", join(dir, "wt"), "-b", "wt"], { cwd: main });
  execFileSync("git", ["worktree", "add", "-q", join(dir, "wt2"), "-b", "wt2"], { cwd: main });
  const wt = join(dir, "wt");
  assert.ok(core.blockedReason("npx tsc --noEmit", { cwd: wt }), "no node_modules yet: npx would download");
  assert.equal(core.ensureNodeModules(wt), "linked");
  assert.ok(existsSyncSafe(join(wt, "node_modules", ".bin", "tsc.cmd")));
  assert.equal(core.blockedReason("npx tsc --noEmit", { cwd: wt }), null);
  assert.equal(core.ensureNodeModules(wt), "present");
  await writeFile(join(dir, "wt2", "package-lock.json"), '{"v":2}');
  assert.equal(core.ensureNodeModules(join(dir, "wt2")), "lock-differs");
  assert.equal(core.ensureNodeModules(join(dir, "nope")), "not-node");
  void git;
}));

test("oc2 hooks: a compaction event resets the read memory, so no false 'already read' note", () => withDir(async (dir) => {
  const file = join(dir, "big.txt");
  await writeFile(file, "x".repeat(5000));
  const hooks = {};
  let push;
  const events = { [Symbol.asyncIterator]: () => ({ next: () => new Promise((r) => (push = r)) }) };
  const ctx = {
    location: { directory: dir },
    options: {},
    tool: { hook: async (n, cb) => ((hooks[n] = cb), {}) },
    event: { subscribe: () => events }
  };
  await createPlugin().setup(ctx);
  const call = async (id) => {
    const before = { tool: "read", sessionID: "s1", id, input: { path: file, offset: 1, limit: 300 } };
    await hooks["execute.before"](before);
    const after = { ...before, status: "completed", result: { content: [{ type: "text", text: "y".repeat(3000) }] } };
    await hooks["execute.after"](after);
    return after.result.content[0].text;
  };
  assert.equal((await call("a")).length, 3000);
  assert.match(await call("b"), /unchanged since you read it/);
  await call("c"); // asking again returns full text
  push({ value: { type: "session.compaction.ended", properties: { sessionID: "s1" } }, done: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await call("d")).length, 3000, "after compaction the full text is sent");
}));

test("oc2 (audit): psFix never rewrites quoted text", () => {
  assert.equal(core.psFix("Write-Output 'keep | head -n 5 literal'"), "Write-Output 'keep | head -n 5 literal'");
  assert.equal(core.psFix('npx tsc | grep -i "a | tail -n 2"'), 'npx tsc | Select-String -Pattern "a | tail -n 2"');
});

test("oc2 (audit): a lone diagnostic survives the maxChars cut", () => {
  const lines = Array.from({ length: 110 }, (_, i) => (i === 55 ? "ERROR UNIQUE_DIAGNOSTIC src/f.ts:7:3" : "x".repeat(500) + i));
  const out = core.compact(lines.join("\n"));
  assert.ok(out.includes("UNIQUE_DIAGNOSTIC src/f.ts:7:3"));
  assert.ok(out.length < 26000);
});

test("oc2 (audit): installs behind flags, nested shells and $( ) are caught", () => {
  const r = (c) => core.blockedReason(c, { cwd: process.cwd() });
  for (const c of ["npm --prefix web install", 'npm "install"', 'bash -c "npm install"', 'powershell -Command "npm ci"', 'Write-Output "$(npm install)"', "pnpm -C web add zod"])
    assert.ok(r(c), "should block: " + c);
  for (const c of ["npm --prefix web test", 'Write-Output "npm install is slow"', "npm run lint"]) assert.equal(r(c), null, "should allow: " + c);
});

test("oc2 (audit): read memory records only the delivered range", () => withDir(async (dir) => {
  const file = join(dir, "big.txt");
  await writeFile(file, "x".repeat(5000));
  const hooks = {};
  await createPlugin().setup({ location: { directory: dir }, options: {}, tool: { hook: async (n, cb) => ((hooks[n] = cb), {}) } });
  const read = async (id, input, output) => {
    const before = { tool: "read", sessionID: "s1", id, input };
    await hooks["execute.before"](before);
    const after = { ...before, status: "completed", result: { output, content: [{ type: "text", text: "y".repeat(3000) }] } };
    await hooks["execute.after"](after);
    return after.result.content[0].text;
  };
  // asked for 2000 lines, host delivered only up to line 120
  await read("a", { path: file }, { type: "text-page", offset: 0, truncated: true, next: 120 });
  assert.equal((await read("b", { path: file, offset: 150, limit: 10 }, { type: "text-page", offset: 150 })).length, 3000, "unseen range is sent");
}));

test("oc2 (audit): string content is trimmed too; allow-install does not lift the dev-server block", () => withDir(async (dir) => {
  const hooks = {};
  await createPlugin().setup({ location: { directory: dir }, options: { maxLines: 10, head: 2, tail: 2 }, tool: { hook: async (n, cb) => ((hooks[n] = cb), {}) } });
  const after = { tool: "shell", sessionID: "s", id: "x", input: {}, status: "completed", result: { content: Array.from({ length: 100 }, (_, i) => "l" + i).join("\n") } };
  await hooks["execute.after"](after);
  assert.match(after.result.content, /lines omitted/);
  await mkdir(join(dir, ".opencode"), { recursive: true });
  await writeFile(join(dir, ".opencode", "allow-install"), "");
  await hooks["execute.before"]({ tool: "shell", sessionID: "s", id: "y", input: { command: "npm install x" } });
  await assert.rejects(hooks["execute.before"]({ tool: "shell", sessionID: "s", id: "z", input: { command: "npm run dev" } }), /dev server/);
}));

test("oc2 (audit 2): same-mtime same-size edit is never answered with 'unchanged'", () => withDir(async (dir) => {
  const { stat, utimes } = await import("node:fs/promises");
  const file = join(dir, "a.ts");
  await writeFile(file, "a".repeat(4000));
  const st = await stat(file);
  const hooks = {};
  await createPlugin().setup({ location: { directory: dir }, options: {}, tool: { hook: async (n, cb) => ((hooks[n] = cb), {}) } });
  const read = async (id) => {
    const b = { tool: "read", sessionID: "s", id, input: { path: file, offset: 1, limit: 300 } };
    await hooks["execute.before"](b);
    const a = { ...b, status: "completed", result: { output: { type: "text-page", offset: 1 }, content: [{ type: "text", text: "x".repeat(3000) }] } };
    await hooks["execute.after"](a);
    return a.result.content[0].text;
  };
  await read("1");
  await writeFile(file, "b".repeat(4000));
  await utimes(file, st.atime, st.mtime);
  assert.equal((await read("2")).length, 3000);
}));

test("audit 2: claude allow-install does not lift the dev-server rule; kilo blocks whole uv.lock reads", () => withDir(async (dir) => {
  const { spawnSync } = await import("node:child_process");
  await mkdir(join(dir, ".claude"), { recursive: true });
  await writeFile(join(dir, ".claude", "allow-install"), "");
  const run = (command) => spawnSync(process.execPath, [join(process.cwd(), "plugins", "claude-code", "hooks.mjs")], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: dir, tool_input: { command } }), encoding: "utf8" }).stdout;
  assert.match(run("npm run dev"), /deny/);
  assert.doesNotMatch(run("npm install zod"), /deny/);
  const { AiCodingTokenOptimizer: Kilo } = await import(pathToFileURL(join(process.cwd(), "plugins", "kilo", "ai-coding-token-optimizer.js")).href);
  const k = await Kilo({ directory: dir });
  await assert.rejects(k["tool.execute.before"]({ tool: "read", sessionID: "s", callID: "c" }, { args: { filePath: join(dir, "uv.lock") } }), /lock files/);
}));
