import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { blockedReason } from "../plugins/opencode-v2/core.js";
import { createPlugin } from "../plugins/opencode-v2/server.js";
import { AiCodingTokenOptimizer as Kilo } from "../plugins/kilo/ai-coding-token-optimizer.js";
import { handle } from "../plugins/claude-code/hooks.mjs";

const cli = join(process.cwd(), "bin", "optimizer.mjs");
const manifestName = ".ai-coding-token-optimizer.json";
const start = "<!-- ai-coding-token-optimizer:start -->";
const end = "<!-- ai-coding-token-optimizer:end -->";
const imports = { "CLAUDE.md": "@AGENTS.md", "GEMINI.md": "@./AGENTS.md" };
const read = (dir, rel) => readFile(join(dir, rel), "utf8");
const run = (...args) => {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "atco-253-"));
  try { return await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test("v2.5.3: empty init creates owned one-line native imports; rerun and uninstall are stable", () => withDir(async (dir) => {
  run("init", dir);
  const manifest = await read(dir, manifestName);
  const state = JSON.parse(manifest);
  assert.equal(state.version, "2.7.1");
  assert.equal(state.entry, "AGENTS.md");
  for (const [rel, line] of Object.entries(imports)) {
    assert.equal(await read(dir, rel), line + "\n");
    assert.equal(state.createdState[rel].importLine, line);
  }
  assert.match(await read(dir, "AGENTS.md"), /Every turn re-sends/);
  assert.doesNotMatch(run("init", dir), /Updated|Created/);
  assert.equal(await read(dir, manifestName), manifest);
  assert.match(run("doctor", dir), /profile_drift=false/);
  run("uninstall", dir, "--yes");
  for (const rel of ["AGENTS.md", ...Object.keys(imports), manifestName]) assert.equal(existsSync(join(dir, rel)), false);
}));

test("v2.5.3: existing AGENTS gets missing imports without losing user rules", () => withDir(async (dir) => {
  await writeFile(join(dir, "AGENTS.md"), "# User rules\n");
  run("init", dir);
  assert.match(await read(dir, "AGENTS.md"), /^# User rules\n/);
  for (const [rel, line] of Object.entries(imports)) assert.equal(await read(dir, rel), line + "\n");
  run("uninstall", dir, "--yes");
  assert.equal(await read(dir, "AGENTS.md"), "# User rules\n");
}));

test("v2.5.3: pre-existing imports are never adopted; redundant managed pointers are removed", () => withDir(async (dir) => {
  await writeFile(join(dir, "AGENTS.md"), "# User rules\n");
  const original = { "CLAUDE.md": "# Claude\n\n  @./AGENTS.md  \n", "GEMINI.md": "@AGENTS.md\n\n# Gemini\n" };
  for (const [rel, text] of Object.entries(original)) await writeFile(join(dir, rel), text);
  run("init", dir);
  for (const [rel, text] of Object.entries(original)) assert.equal(await read(dir, rel), text);
  const state = JSON.parse(await read(dir, manifestName));
  for (const rel of Object.keys(imports)) assert.ok(!state.managed.includes(rel));
  await writeFile(join(dir, "CLAUDE.md"), original["CLAUDE.md"] + `\n${start}\nSee AGENTS.md for the canonical optimizer rules.\n${end}\n`);
  run("init", dir);
  assert.doesNotMatch(await read(dir, "CLAUDE.md"), /ai-coding-token-optimizer:start/);
  assert.match(await read(dir, "CLAUDE.md"), /@\.\/AGENTS\.md/);
  run("uninstall", dir, "--yes");
  assert.match(await read(dir, "CLAUDE.md"), /# Claude/);
  assert.equal(await read(dir, "GEMINI.md"), original["GEMINI.md"]);
}));

test("v2.5.3: user entries get native imports only inside the removable pointer block", () => withDir(async (dir) => {
  const originals = { "AGENTS.md": "# Rules\n", "CLAUDE.md": "# Claude rules\n", "GEMINI.md": "# Gemini rules\n" };
  for (const [rel, text] of Object.entries(originals)) await writeFile(join(dir, rel), text);
  run("init", dir);
  for (const [rel, line] of Object.entries(imports)) {
    const text = await read(dir, rel);
    assert.ok(text.indexOf(line) > text.indexOf(start) && text.indexOf(line) < text.indexOf(end));
    assert.doesNotMatch(text, /Every turn re-sends/);
  }
  const manifest = await read(dir, manifestName);
  run("init", dir);
  assert.equal(await read(dir, manifestName), manifest);
  run("uninstall", dir, "--yes");
  for (const [rel, text] of Object.entries(originals)) assert.equal(await read(dir, rel), text);
}));

test("v2.5.3: edited import stubs keep their original ownership hash and all user bytes", () => withDir(async (dir) => {
  run("init", dir);
  const before = JSON.parse(await read(dir, manifestName));
  for (const [rel, line] of Object.entries(imports)) await writeFile(join(dir, rel), `# User\r\n${line}\r\n\r\nKeep this.\r\n`);
  run("init", dir);
  const after = JSON.parse(await read(dir, manifestName));
  for (const rel of Object.keys(imports)) assert.deepEqual(after.createdState[rel], before.createdState[rel]);
  run("uninstall", dir, "--yes");
  for (const rel of Object.keys(imports)) assert.equal(await read(dir, rel), "# User\r\n\r\nKeep this.\r\n");
}));

test("v2.5.3: replaced import lines are user-owned and dry-run never writes stubs or hooks", () => withDir(async (dir) => {
  run("init", dir, "--with-claude-hooks", "--dry-run");
  for (const rel of ["AGENTS.md", ...Object.keys(imports), manifestName, ".claude"]) assert.equal(existsSync(join(dir, rel)), false);
  run("init", dir);
  await writeFile(join(dir, "CLAUDE.md"), "@OTHER.md\n# User\n");
  run("uninstall", dir, "--yes");
  assert.equal(await read(dir, "CLAUDE.md"), "@OTHER.md\n# User\n");
}));

test("v2.5.3: imports and pristine host files do not inflate profile, evidence, or maps", () => withDir(async (dir) => {
  await writeFile(join(dir, "package.json"), '{"workspaces":["packages/*"]}\n');
  run("init", dir, "--with-kilo-plugin", "--with-opencode-plugin", "--with-claude-hooks");
  const manifest = await read(dir, manifestName);
  const map = await read(dir, "docs/map/PRODUCT.md");
  assert.match(run("doctor", dir), /profile_drift=false/);
  assert.doesNotMatch(run("init", dir), /Updated|Created/);
  assert.equal(await read(dir, manifestName), manifest);
  assert.equal(await read(dir, "docs/map/PRODUCT.md"), map);
  const settings = JSON.parse(await read(dir, ".claude/settings.json"));
  settings.permissions = { allow: ["Bash(npm test)"] };
  await writeFile(join(dir, ".claude/settings.json"), JSON.stringify(settings));
  await writeFile(join(dir, "CLAUDE.md"), "@AGENTS.md\n# User rules\n");
  const profile = JSON.parse(run("profile", dir, "--json"));
  assert.equal(profile.files, JSON.parse(manifest).profile.files + 2, "edited owned files count as user content");
  run("uninstall", dir, "--yes");
  assert.deepEqual(JSON.parse(await read(dir, ".claude/settings.json")), { permissions: settings.permissions });
}));

test("v2.5.3: pre-existing identical imports/settings remain user-owned", () => withDir(async (dir) => {
  await writeFile(join(dir, "AGENTS.md"), "# Rules\n");
  for (const [rel, line] of Object.entries(imports)) await writeFile(join(dir, rel), line + "\n");
  await mkdir(join(dir, ".claude"));
  await writeFile(join(dir, ".claude/settings.json"), "{}\n");
  run("init", dir, "--with-claude-hooks");
  const state = JSON.parse(await read(dir, manifestName));
  for (const rel of [...Object.keys(imports), ".claude/settings.json"]) assert.ok(!state.managed.includes(rel));
  run("uninstall", dir, "--yes");
  for (const [rel, line] of Object.entries(imports)) assert.equal(await read(dir, rel), line + "\n");
  assert.deepEqual(JSON.parse(await read(dir, ".claude/settings.json")), {});
}));

test("v2.5.3: legacy Claude/Gemini canonical layouts are preserved", () => withDir(async (dir) => {
  await writeFile(join(dir, "CLAUDE.md"), "# Legacy Claude\n");
  await writeFile(join(dir, "GEMINI.md"), "# Legacy Gemini\n");
  run("init", dir);
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  assert.match(await read(dir, "CLAUDE.md"), /Every turn re-sends/);
  assert.match(await read(dir, "GEMINI.md"), /^@\.\/CLAUDE\.md$/m);
  assert.match(await read(dir, "GEMINI.md"), /See CLAUDE.md for the canonical optimizer rules/);
}));

test("v2.5.3: literal quoted shell examples/substitutions are allowed; executable ones are denied", () => {
  for (const command of [
    "Write-Output '$(npm ci)'", "printf '%s' 'bash -c \"npm ci\"'",
    'git commit -m "document bash -c \'npm ci\'"', "$x = @'\n$(npm ci)\n'@; Write-Output $x"
  ]) assert.equal(blockedReason(command), null, command);
  for (const command of ['bash -c "npm ci"', "sh -c 'npm ci'", 'Write-Output "$(npm ci)"', "echo $(npm ci)"]) {
    assert.match(blockedReason(command), /package install/, command);
  }
});

test("v2.5.3: package-manager flags/quoted scripts cannot bypass dev/build rules; narrow checks stay allowed", () => {
  for (const command of ['npm --prefix web run dev', 'pnpm -C web dev', 'yarn --cwd web run --silent serve', 'npm run "dev"']) {
    assert.match(blockedReason(command), /dev server/, command);
  }
  for (const command of ['npm --prefix web run build', 'pnpm -C web build', 'bun run "build"']) {
    assert.equal(blockedReason(command), null, command);
    assert.match(blockedReason(command, { blockBuild: true }), /full build/, command);
  }
  for (const command of ['npm --prefix web run typecheck', 'pnpm -C web test', 'yarn --cwd web lint', 'npm run --silent lint', 'node --test test/one.test.mjs']) {
    assert.equal(blockedReason(command, { blockBuild: true }), null, command);
    assert.equal(handle({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }), null, command);
  }
});

test("v2.5.3: Kilo allow-install lifts only install/download rules, and local checks honor command workdir", () => withDir(async (dir) => {
  const hooks = await Kilo({ directory: dir });
  const before = (command, extra = {}) => hooks["tool.execute.before"]({ tool: "bash", sessionID: "s" }, { args: { command, ...extra } });
  await mkdir(join(dir, "web/node_modules/.bin"), { recursive: true });
  for (const bin of ["tsc", "eslint", "vitest"]) await writeFile(join(dir, "web/node_modules/.bin", bin + ".cmd"), "");
  for (const [bin, args] of [["tsc", "--noEmit"], ["eslint", "src/a.ts"], ["vitest", "run src/a.test.ts"]]) {
    await before(`npx ${bin} ${args}`, { workdir: join(dir, "web") });
    await before(`npx ${bin} ${args}`, { cwd: join(dir, "web") });
  }
  await mkdir(join(dir, ".kilo"), { recursive: true });
  await writeFile(join(dir, ".kilo/allow-install"), "");
  await writeFile(join(dir, ".kilo/block-build"), "");
  await before("npm ci");
  await assert.rejects(before("npm run dev"), /dev server/);
  await assert.rejects(before("npm run build"), /full build/);
}));

async function kiloRead(dir) {
  const hooks = await Kilo({ directory: dir });
  let n = 0;
  return async (args = {}, metadata = {}, text = "x".repeat(3000)) => {
    const input = { tool: "read", sessionID: "s", callID: String(++n) };
    const before = { args: { filePath: join(dir, "big.txt"), offset: 0, limit: 500, ...args } };
    await hooks["tool.execute.before"](input, before);
    const after = { output: text, metadata };
    await hooks["tool.execute.after"]({ ...input, args: before.args }, after);
    return after.output;
  };
}

test("v2.5.3: Kilo same-size same-mtime edits are not hidden", () => withDir(async (dir) => {
  const file = join(dir, "big.txt");
  await writeFile(file, "a".repeat(4000));
  const time = new Date("2025-01-01T00:00:00Z");
  await utimes(file, time, time);
  const before = await stat(file);
  const call = await kiloRead(dir);
  await call();
  await writeFile(file, "b".repeat(4000));
  await utimes(file, before.atime, before.mtime);
  assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
  assert.equal((await call()).length, 3000);
}));

test("v2.5.3: Kilo remembers only delivered read ranges, including text-only truncation notices", () => withDir(async (dir) => {
  await writeFile(join(dir, "big.txt"), "a".repeat(5000));
  for (const metadata of [{ truncated: true, next: 100 }, { truncated: true }, { truncated: true, next: 0 }, { next: -1 }]) {
    const call = await kiloRead(dir);
    await call({}, metadata);
    assert.equal((await call({ offset: 150, limit: 250 })).length, 3000, JSON.stringify(metadata));
  }
  const call = await kiloRead(dir);
  await call({}, {}, "x".repeat(3000) + "\n(Output truncated at 50000 bytes. Use 'offset' parameter to read beyond line 100)\n</file>");
  assert.equal((await call({ offset: 150, limit: 250 })).length, 3000);
}));

test("v2.5.3: OpenCode invalid next offsets never claim an undelivered read", () => withDir(async (dir) => {
  const path = join(dir, "big.txt");
  await writeFile(path, "a".repeat(5000));
  for (const output of [{ truncated: true, next: 50 }, { truncated: true, next: 0 }, { truncated: true, next: -1 }, { next: 50 }, { truncated: true }]) {
    const hooks = {};
    await createPlugin().setup({ location: { directory: dir }, tool: { hook: async (name, cb) => { hooks[name] = cb; } } });
    const call = async (id, page) => {
      const e = { tool: "read", sessionID: "s", id, input: { path, offset: 50, limit: 300 } };
      await hooks["execute.before"](e);
      Object.assign(e, { status: "completed", result: { output: page, content: [{ type: "text", text: "x".repeat(3000) }] } });
      await hooks["execute.after"](e);
      return e.result;
    };
    await call("a", output);
    assert.equal((await call("b", {})).content[0].text.length, 3000, JSON.stringify(output));
  }
}));

test("v2.5.3: OpenCode read dedupe replaces both structured and visible text", () => withDir(async (dir) => {
  const path = join(dir, "big.txt");
  await writeFile(path, "a".repeat(5000));
  const hooks = {};
  await createPlugin().setup({ location: { directory: dir }, tool: { hook: async (name, cb) => { hooks[name] = cb; } } });
  const call = async (id) => {
    const e = { tool: "read", sessionID: "s", id, input: { path, offset: 0, limit: 300 } };
    await hooks["execute.before"](e);
    const text = "x".repeat(3000);
    Object.assign(e, { status: "completed", result: { output: { content: text, output: text }, content: [{ type: "text", text }] } });
    await hooks["execute.after"](e);
    return e.result;
  };
  await call("a");
  const result = await call("b");
  assert.match(result.content[0].text, /unchanged since you read it/);
  assert.equal(result.output.output, result.content[0].text);
  assert.equal(result.output.content, result.content[0].text);
}));

test("v2.5.3: installed Claude hook fails open when its shared core is missing or broken", () => withDir(async (dir) => {
  run("init", dir, "--with-claude-hooks");
  const base = join(dir, ".claude/hooks/ai-coding-token-optimizer");
  await rm(join(base, "core.js"));
  const invoke = () => spawnSync(process.execPath, [join(base, "hooks.mjs")], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm ci" } }), encoding: "utf8" });
  for (const broken of [false, true]) {
    if (broken) await writeFile(join(base, "core.js"), "throw new Error('broken runtime');\n");
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
  const installed = await import(pathToFileURL(join(base, "hooks.mjs")).href);
  assert.equal(installed.handle({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm ci" } }), null);
}));
