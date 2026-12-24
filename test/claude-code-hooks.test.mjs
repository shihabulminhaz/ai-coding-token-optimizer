import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { handle } from "../plugins/claude-code/hooks.mjs";

const script = join(process.cwd(), "plugins", "claude-code", "hooks.mjs");
const pre = (command, extra = {}) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: tmpdir(), ...extra });
const post = (tool_response, extra = {}) => ({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "x" }, tool_response, cwd: tmpdir(), ...extra });
const longOut = (unique) => Array.from({ length: 300 }, (_, i) => (i === 150 ? unique : `noise line ${i}`)).join("\n");

test("claude hooks: PreToolUse denies installs and dev servers with a reason", () => {
  for (const cmd of ["npm install", "npm --prefix web install", 'bash -c "pnpm add zod"', "pip install requests", "npm run dev"]) {
    const out = handle(pre(cmd));
    assert.equal(out?.hookSpecificOutput?.hookEventName, "PreToolUse", cmd);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny", cmd);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /ai-coding-token-optimizer: (package install|dev server)/, cmd);
  }
});

test("claude hooks: PreToolUse leaves normal and text-only commands to the normal permission flow", () => {
  for (const cmd of ["npm test", "git commit -m 'run npm install later'", "echo npm install", "node --test", "npm run build"]) {
    assert.equal(handle(pre(cmd)), null, cmd);
  }
  assert.equal(handle({ ...pre("npm install"), tool_name: "Read" }), null, "only shell tools");
  assert.equal(handle(pre("npm install"), { flags: { allowInstall: true } }), null, ".claude/allow-install");
});

test("claude hooks: PreToolUse never rewrites the command (no updatedInput)", () => {
  const out = handle(pre("Get-ChildItem | head -n 5"));
  assert.equal(out, null);
});

test("claude hooks: PostToolUse compacts long stdout, keeps the shape and a lone middle error", () => {
  const resp = { stdout: longOut("ERROR UNIQUE_DIAGNOSTIC src/f.ts:7:3"), stderr: "", interrupted: false, isImage: false };
  const out = handle(post(resp));
  const u = out?.hookSpecificOutput?.updatedToolOutput;
  assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.deepEqual(Object.keys(u).sort(), ["interrupted", "isImage", "stderr", "stdout"]);
  assert.equal(u.interrupted, false);
  assert.equal(u.isImage, false);
  assert.equal(u.stderr, "");
  assert.ok(u.stdout.length < resp.stdout.length);
  assert.match(u.stdout, /UNIQUE_DIAGNOSTIC src\/f\.ts:7:3/);
  assert.match(u.stdout, /omitted by ai-coding-token-optimizer/);
});

test("claude hooks: PostToolUse leaves short output, errors-as-string, images and other tools alone", () => {
  assert.equal(handle(post({ stdout: "ok\n", stderr: "", interrupted: false, isImage: false })), null);
  assert.equal(handle(post("Exit code 1\n" + longOut("x"))), null, "failed call: tool_response is a string");
  assert.equal(handle(post({ stdout: longOut("x"), stderr: "", interrupted: false, isImage: true })), null);
  assert.equal(handle({ ...post({ stdout: longOut("x"), stderr: "" }), tool_name: "Grep" }), null);
  assert.equal(handle(post({ stdout: longOut("x"), stderr: "" }), { flags: { noCompact: true } }), null);
  assert.equal(handle(post({ stdout: longOut("x"), stderr: "" }), { compact: false }), null);
});

test("claude hooks: other events (PostCompact, SessionStart) are no-ops", () => {
  assert.equal(handle({ hook_event_name: "PostCompact", trigger: "auto", compact_summary: "s" }), null);
  assert.equal(handle({ hook_event_name: "SessionStart", source: "compact" }), null);
  assert.equal(handle(null), null);
});

test("claude hooks: CLI reads stdin JSON, prints the reply, and fails open on bad input", async () => {
  const run = (input) => spawnSync(process.execPath, [script], { input, encoding: "utf8" });
  const deny = run(JSON.stringify(pre("npm install")));
  assert.equal(deny.status, 0);
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
  const allow = run(JSON.stringify(pre("npm test")));
  assert.equal(allow.status, 0);
  assert.equal(allow.stdout, "");
  const bad = run("not json");
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, "");
  // .claude/allow-install in the hook's cwd lets the command through.
  const dir = await mkdtemp(join(tmpdir(), "cc-hooks-"));
  try {
    await mkdir(join(dir, ".claude"));
    await (await import("node:fs/promises")).writeFile(join(dir, ".claude", "allow-install"), "");
    const ok = run(JSON.stringify(pre("npm install", { cwd: dir })));
    assert.equal(ok.stdout, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("claude hooks: example settings snippet wires both events to the shell tools", async () => {
  const cfg = JSON.parse(await readFile(join(process.cwd(), "plugins", "claude-code", "settings.example.json"), "utf8"));
  for (const ev of ["PreToolUse", "PostToolUse"]) {
    const [entry] = cfg.hooks[ev];
    assert.equal(entry.matcher, "Bash|PowerShell");
    assert.equal(entry.hooks[0].type, "command");
    assert.match(entry.hooks[0].command, /plugins\/claude-code\/hooks\.mjs/);
  }
});

test("claude hooks: PowerShell tool gets the same install block and trimming", () => {
  const denied = handle({ ...pre("npm install left-pad"), tool_name: "PowerShell" });
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(handle({ ...pre("Get-ChildItem"), tool_name: "PowerShell" }), null);
  const stdout = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
  const out = handle({ ...post({ stdout, stderr: "", interrupted: false, isImage: false }), tool_name: "PowerShell" });
  assert.ok(out.hookSpecificOutput.updatedToolOutput.stdout.length < stdout.length);
});

test("claude hooks: --stats writes sizes only, never commands or output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atco-stats-"));
  try {
    const statsFile = join(dir, "stats.jsonl");
    handle(pre("npm install secret-package"), { statsFile });
    handle(post({ stdout: "private text", stderr: "", interrupted: false, isImage: false }), { statsFile });
    const text = await readFile(statsFile, "utf8");
    assert.equal(text.trim().split("\n").length, 2);
    assert.doesNotMatch(text, /secret-package|private text/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
