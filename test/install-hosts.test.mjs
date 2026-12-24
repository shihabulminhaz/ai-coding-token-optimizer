import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const cli = join(process.cwd(), "bin", "optimizer.mjs");
const run = (...a) => execFileSync(process.execPath, [cli, ...a], { encoding: "utf8" });

test("init --with-opencode-plugin --with-claude-hooks: runnable copies, settings merged, idempotent, clean uninstall", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atco-hosts-"));
  try {
    await writeFile(join(dir, "package.json"), '{"name":"app","private":true}\n');
    await mkdir(join(dir, ".claude"), { recursive: true });
    const other = { permissions: { allow: ["Bash(npm test)"] }, hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "node other.mjs" }] }] } };
    await writeFile(join(dir, ".claude", "settings.json"), JSON.stringify(other, null, 2));

    run("init", dir, "--with-opencode-plugin", "--with-claude-hooks");
    const oc = join(dir, ".opencode", "plugins", "ai-coding-token-optimizer");
    const ch = join(dir, ".claude", "hooks", "ai-coding-token-optimizer");
    for (const f of ["server.js", "core.js", "diagnostics.js", "package.json"]) assert.ok(existsSync(join(oc, f)), f);
    for (const f of ["hooks.mjs", "core.js", "diagnostics.js", "package.json"]) assert.ok(existsSync(join(ch, f)), f);

    const s = JSON.parse(await readFile(join(dir, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(s.permissions, other.permissions, "other settings kept");
    assert.equal(s.hooks.PreToolUse.length, 2, "other hook kept + ours");
    assert.equal(s.hooks.PostToolUse.length, 1);

    // The copied hook really runs from the project: denies an install, trims long output.
    const hook = (input) => spawnSync(process.execPath, [join(ch, "hooks.mjs")], { input: JSON.stringify({ cwd: dir, tool_name: "Bash", ...input }), encoding: "utf8" }).stdout;
    assert.match(hook({ hook_event_name: "PreToolUse", tool_input: { command: "npm install left-pad" } }), /"deny"/);
    const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
    assert.match(hook({ hook_event_name: "PostToolUse", tool_input: { command: "x" }, tool_response: { stdout: long, stderr: "", interrupted: false, isImage: false } }), /lines omitted/);
    // The copied OpenCode plugin imports cleanly.
    const mod = await import("file:///" + join(oc, "server.js").replaceAll("\\", "/"));
    assert.equal(mod.default.id, "ai-coding-token-optimizer");

    run("init", dir, "--with-opencode-plugin", "--with-claude-hooks");
    const s2 = JSON.parse(await readFile(join(dir, ".claude", "settings.json"), "utf8"));
    assert.equal(s2.hooks.PreToolUse.length, 2, "re-run does not duplicate hooks");

    run("uninstall", dir, "--yes");
    const s3 = JSON.parse(await readFile(join(dir, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(s3, other, "only our hooks removed");
    assert.ok(!existsSync(oc) && !existsSync(ch), "copies removed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init --with-kilo-plugin: installed plugin imports its shared runtime and blocks installs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atco-kilo-"));
  try {
    await writeFile(join(dir, "package.json"), '{"name":"app","private":true}\n');
    run("init", dir, "--with-kilo-plugin");
    const plugin = join(dir, ".kilo", "plugin", "ai-coding-token-optimizer.js");
    assert.match(await readFile(plugin, "utf8"), /"\.\.\/ai-coding-token-optimizer\/core\.js"/);
    const { AiCodingTokenOptimizer: P } = await import("file:///" + plugin.replaceAll("\\", "/"));
    const hooks = await P({ directory: dir });
    await assert.rejects(hooks["tool.execute.before"]({ tool: "bash", sessionID: "s" }, { args: { command: 'bash -c "npm install x"' } }), /Blocked/);
    run("uninstall", dir, "--yes");
    assert.ok(!existsSync(join(dir, ".kilo", "ai-coding-token-optimizer")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uninstall leaves no empty .claude/settings.json behind when init created it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atco-clean-"));
  try {
    run("init", dir, "--with-claude-hooks");
    assert.ok(existsSync(join(dir, ".claude", "settings.json")));
    run("uninstall", dir, "--yes");
    assert.ok(!existsSync(join(dir, ".claude", "settings.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
