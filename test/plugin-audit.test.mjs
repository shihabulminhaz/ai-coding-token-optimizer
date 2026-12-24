import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PolicyError, blockedReason, failOpen } from "../plugins/opencode-v2/core.js";
import { createPlugin } from "../plugins/opencode-v2/server.js";
import { AiCodingTokenOptimizer as Kilo } from "../plugins/kilo/ai-coding-token-optimizer.js";

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "atco-audit-"));
  try {
    await writeFile(join(dir, "big.txt"), "a".repeat(10000));
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}: file contents`).join("\n");

async function load(host, dir) {
  const hooks = {};
  if (host === "Kilo") Object.assign(hooks, await Kilo({ directory: dir }));
  else await createPlugin().setup({ location: { directory: dir }, tool: { hook: async (name, cb) => { hooks[name] = cb; } } });
  let n = 0;
  const before = async (tool, args) => {
    const input = { tool, sessionID: "s", id: String(++n), callID: String(n), input: args };
    if (host === "Kilo") {
      const out = { args };
      await hooks["tool.execute.before"](input, out);
      input.args = out.args;
    } else await hooks["execute.before"](input);
    return input;
  };
  const read = async (args = {}, text = lines(500), page = {}) => {
    const input = await before("read", { path: join(dir, "big.txt"), offset: 0, limit: 500, ...args });
    if (host === "Kilo") {
      const result = { output: text, metadata: page };
      await hooks["tool.execute.after"](input, result);
      return result.output;
    }
    const e = { ...input, status: "completed", result: { content: [{ type: "text", text }], output: { output: text, ...page } } };
    await hooks["execute.after"](e);
    return e.result.content[0].text;
  };
  return { hooks, read, shell: (command, extra = {}) => before(host === "Kilo" ? "bash" : "shell", { command, ...extra }) };
}

test("policy: single-quoted shell scripts and expandable here-strings are executable", () => {
  for (const command of [
    "sh -c 'npm --prefix web ci'",
    "bash -c 'npm run \"dev\"'",
    '$x = @"\n$(npm --prefix web ci)\n"@; Write-Output $x'
  ]) assert.ok(blockedReason(command), command);
});

test("policy: printed arguments stay literal even beside an executable substitution", () => {
  for (const command of ["printf '%s' npm install", 'Write-Output "literal npm ci $(Get-Date)"']) {
    assert.equal(blockedReason(command), null, command);
  }
});

test("policy: directory changes still check executable substitutions", () => withDir(async (dir) => {
  for (const command of ['cd "$(npm ci)"', "Set-Location $(npm run dev)"]) {
    assert.ok(blockedReason(command, { cwd: dir }), command);
  }
}));

test("policy: nested shells preserve script quoting and do not execute positional arguments", () => {
  for (const command of ["bash -c 'true' 'npm ci'", "pwsh -Command Select-String -Pattern 'npm ci' file.txt"]) {
    assert.equal(blockedReason(command), null, command);
  }
  assert.ok(blockedReason('wsl -- bash -c \'npm "ci"\''));
});

test("policy: quoted local binaries and package-manager directories keep narrow checks allowed", () => withDir(async (dir) => {
  const web = join(dir, "web app");
  await mkdir(join(web, "node_modules/.bin"), { recursive: true });
  await writeFile(join(web, "node_modules/.bin/tsc.cmd"), "");
  for (const command of [
    'cd "web app"; npx "tsc" --noEmit',
    'npm --prefix "web app" exec tsc --noEmit',
    'cd "web app"; bash -c \'npx tsc --noEmit\''
  ]) assert.equal(blockedReason(command, { cwd: dir, blockBuild: true }), null, command);
  await rm(join(web, "node_modules"), { recursive: true });
  assert.match(blockedReason('npm --prefix "web app" exec tsc --noEmit', { cwd: dir }), /package download/);
}));

test("shared hook guard: unexpected sync/async errors fail open; only PolicyError escapes", async () => {
  for (const wrap of [(fn) => fn, (fn) => async () => fn()]) {
    const unexpected = wrap(() => { throw new Error("Blocked by a broken host API"); });
    assert.equal(await failOpen(unexpected, "original")(), "original");
    const policy = new PolicyError("intentional denial");
    const denied = wrap(() => { throw policy; });
    await assert.rejects(async () => failOpen(denied)(), (error) => error === policy);
  }
});

test("Kilo: initialization failures return an inert plugin", async () => {
  assert.deepEqual(await Kilo({ directory: {} }), {});
  assert.deepEqual(await Kilo(null), {});
});

test("OpenCode: missing or failing host setup APIs fail open", async () => {
  await createPlugin().setup();
  await createPlugin().setup(null);
  await createPlugin().setup({ tool: { hook: async () => { throw new Error("host unavailable"); } } });
});

test("OpenCode: deferred tool transforms and shell callbacks fail open", () => withDir(async (dir) => {
  let transform, shell;
  await createPlugin().setup({
    location: { directory: dir },
    options: { dropTools: ["browser_*"] },
    tool: { transform: async (cb) => { transform = cb; }, hook: async () => {} },
    shell: { hook: async (_name, cb) => { shell = cb; } }
  });
  assert.doesNotThrow(() => transform({ list: () => { throw new Error("host unavailable"); } }));
  const event = Object.freeze({ shell: "pwsh.exe", command: "git status | tail -n 10" });
  await shell(event);
  assert.equal(event.command, "git status | tail -n 10");
}));

test("Kilo: allow-install cannot hide a later dev server or opted-in build", () => withDir(async (dir) => {
  const { shell } = await load("Kilo", dir);
  await mkdir(join(dir, ".kilo"), { recursive: true });
  await writeFile(join(dir, ".kilo/allow-install"), "");
  await writeFile(join(dir, ".kilo/block-build"), "");
  await shell("npm ci; npm run lint");
  await assert.rejects(shell("npm ci; npm run dev"), /dev server/);
  await assert.rejects(shell("npm ci; npm run build"), /full build/);
}));

for (const host of ["Kilo", "OpenCode"]) {
  test(`${host}: complete reads at nonzero offsets still dedupe and can be requested again`, () => withDir(async (dir) => {
    const { read } = await load(host, dir);
    const args = { offset: 1000, limit: 500 };
    await read(args);
    assert.match(await read(args), /unchanged since you read/);
    assert.equal(await read(args), lines(500));
  }));

  test(`${host}: next alone only remembers the delivered prefix`, () => withDir(async (dir) => {
    const { read } = await load(host, dir);
    await read({}, lines(100), { next: 100 });
    assert.equal(await read({ offset: 150, limit: 250 }), lines(500));
  }));

  test(`${host}: a continuation must be backed by lines, not character count`, () => withDir(async (dir) => {
    const { read } = await load(host, dir);
    await read({}, "x".repeat(3000), { truncated: true, next: 500 });
    assert.equal(await read({ offset: 150, limit: 250 }), lines(500));
  }));

  test(`${host}: a continuation at a nonzero offset remembers only its backed prefix`, () => withDir(async (dir) => {
    const { read } = await load(host, dir);
    await read({ offset: 1000, limit: 1000 }, lines(300), { truncated: true, next: 1300 });
    assert.match(await read({ offset: 1000, limit: 250 }), /unchanged since you read/);
    assert.equal(await read({ offset: 1350, limit: 250 }), lines(500));
  }));

  test(`${host}: paged results never get replaced by a duplicate note`, () => withDir(async (dir) => {
    for (const page of [{ truncated: true, next: 100 }, { truncated: true }, { next: 100 }]) {
      const { read } = await load(host, dir);
      await read();
      assert.equal(await read({}, lines(100), page), lines(100), JSON.stringify(page));
    }
    const { read } = await load(host, dir);
    await read();
    const text = lines(100) + "\n(Output truncated at 50000 bytes. Use 'offset' parameter to read beyond line 100)\n</file>";
    assert.equal(await read({}, text), text);
  }));

  test(`${host}: text-only truncation never claims the unseen suffix`, () => withDir(async (dir) => {
    const { read } = await load(host, dir);
    await read({}, lines(100) + "\n(Output truncated. Read beyond line 100)\n</file>");
    assert.equal(await read({ offset: 150, limit: 250 }), lines(500));
  }));

  test(`${host}: files over the hashing limit never hide same-size same-mtime edits`, () => withDir(async (dir) => {
    const file = join(dir, "big.txt");
    const size = 4 * 1024 * 1024 + 1;
    await writeFile(file, "a".repeat(size));
    const time = new Date("2025-01-01T00:00:00Z");
    await utimes(file, time, time);
    const original = await stat(file);
    const { read } = await load(host, dir);
    await read();
    await writeFile(file, "b".repeat(size));
    await utimes(file, original.atime, original.mtime);
    assert.equal((await stat(file)).mtimeMs, original.mtimeMs);
    assert.equal(await read(), lines(500));
  }));

  test(`${host}: unexpected runtime errors fail open without swallowing policy denials`, () => withDir(async (dir) => {
    const { shell } = await load(host, dir);
    await shell("npx tsc --noEmit", { workdir: {} });
    await assert.rejects(shell("npm ci"), /Blocked by ai-coding-token-optimizer/);
  }));

  test(`${host}: empty read results never claim a delivered range`, () => withDir(async (dir) => {
    const { read } = await load(host, dir);
    await read({}, "");
    assert.equal(await read(), lines(500));
  }));

  test(`${host}: output mutation errors fail open and preserve the original result`, () => withDir(async (dir) => {
    const { hooks, shell } = await load(host, dir);
    const input = await shell("node --version");
    const text = lines(500);
    if (host === "Kilo") {
      const output = Object.freeze({ output: text });
      await hooks["tool.execute.after"](input, output);
      assert.equal(output.output, text);
    } else {
      const result = Object.freeze({ content: [{ type: "text", text }] });
      await hooks["execute.after"]({ ...input, status: "completed", result });
      assert.equal(result.content[0].text, text);
    }
  }));
}
