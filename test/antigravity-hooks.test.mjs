import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { handle, wrap } from "../plugins/antigravity/hooks.mjs";

const isWin = process.platform === "win32";
const script = join(process.cwd(), "plugins", "antigravity", "hooks.mjs");
let n = 0;
const conv = () => `test-${process.pid}-${Date.now()}-${n++}`;
const pre = (name, args, extra = {}) => ({ hookEventName: "PreToolUse", toolCall: { name, args }, cwd: tmpdir(), conversationId: "c", ...extra });
const post = (name, args, extra = {}) => ({ ...pre(name, args, extra), hookEventName: "PostToolUse" });
const decode = (cmd) => Buffer.from(/node "[^"]*run\.mjs" \S+ ([\w+/=]+)/.exec(cmd)[1], "base64").toString("utf8");

test("agy hooks: run_command installs and dev servers are denied with a reason", () => {
  for (const cmd of ["npm install", "pnpm add zod", "pip install requests", "npm run dev"]) {
    const out = handle(pre("run_command", { CommandLine: cmd }), { linkNodeModules: false });
    assert.equal(out?.decision, "deny", cmd);
    assert.match(out.reason, /ai-coding-token-optimizer \((package install|dev server)/, cmd);
  }
  assert.notEqual(handle(pre("run_command", { CommandLine: "npm install" }), { linkNodeModules: false, flags: { allowInstall: true } })?.decision, "deny", "allow-install");
});

test("agy hooks: other commands run through run.mjs, with PowerShell pipe fixes on Windows", () => {
  const win = process.platform === "win32"; // elsewhere agy runs bash, which has head
  const fixed = win ? "git log | Select-Object -First 5" : "git log | head -5";
  const out = handle(pre("run_command", { CommandLine: "git log | head -5" }), { linkNodeModules: false });
  assert.equal(out.decision, "allow");
  assert.match(out.overwrite.CommandLine, /node "\S.*run\.mjs" \S+ [\w+/=]+/);
  assert.equal(decode(out.overwrite.CommandLine), fixed);
  assert.equal(handle(pre("run_command", { CommandLine: out.overwrite.CommandLine }), { linkNodeModules: false }), null, "never wraps twice");
  const plain = handle(pre("run_command", { CommandLine: "git log | head -5" }), { linkNodeModules: false, compact: false });
  if (win) assert.equal(plain.overwrite.CommandLine, fixed, "no-compact still fixes pipes");
  else assert.equal(plain, null, "nothing to change");
});

test("agy hooks: read_file guard - lock files, caps, widening", () => {
  const lock = handle(pre("read_file", { Path: "package-lock.json" }, { conversationId: conv() }));
  assert.equal(lock.decision, "deny");
  assert.equal(handle(pre("read_file", { Path: "package-lock.json", StartLine: 1, EndLine: 40 }, { conversationId: conv() }), { readMinLines: 1 }), null, "a small lock-file range is fine");
  const capped = handle(pre("read_file", { Path: "a.ts" }, { conversationId: conv() }), { readMaxLines: 500 });
  assert.deepEqual(capped.overwrite, { EndLine: 500 });
  const widened = handle(pre("read_file", { Path: "a.ts", StartLine: 10, EndLine: 12 }, { conversationId: conv() }), { readMinLines: 250 });
  assert.deepEqual(widened.overwrite, { EndLine: 259 });
});

test("agy hooks: an unchanged range read again is answered once with a note, then returned in full", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-read-"));
  const file = join(dir, "x.ts");
  writeFileSync(file, Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"));
  const c = conv();
  const args = { Path: file, StartLine: 1, EndLine: 300 };
  assert.equal(handle(pre("read_file", args, { conversationId: c })), null);
  handle(post("read_file", args, { conversationId: c }));
  const again = handle(pre("read_file", args, { conversationId: c }));
  assert.equal(again.decision, "deny");
  assert.match(again.reason, /unchanged since you read it/);
  assert.equal(handle(pre("read_file", args, { conversationId: c })), null, "asking again returns the text");
  handle(post("read_file", args, { conversationId: c }));
  writeFileSync(file, "changed");
  assert.equal(handle(pre("read_file", args, { conversationId: c })), null, "a changed file is never deduped");
  const failed = conv();
  handle(post("read_file", args, { conversationId: failed, error: "not found" }));
  assert.equal(handle(pre("read_file", args, { conversationId: failed })), null, "a failed read is not remembered");
});

test("agy hooks: fails open on bad input and ignores other tools", () => {
  assert.equal(handle(null), null);
  assert.equal(handle({ hookEventName: "PreToolUse" }), null);
  assert.equal(handle(pre("grep_search", { Query: "x" })), null);
  const r = spawnSync(process.execPath, [script], { input: "not json", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("agy run.mjs: compacts long output, keeps the error line and the exit code", { skip: !isWin && "needs Windows PowerShell" }, () => {
  const cmd = '1..400 | ForEach-Object { "row $_" }; Write-Output "src/a.ts:3:1 error TS2322: bad"; exit 3';
  const r = spawnSync(process.execPath, [join(process.cwd(), "plugins", "antigravity", "run.mjs"), conv(), Buffer.from(cmd).toString("base64")], { encoding: "utf8" });
  assert.equal(r.status, 3);
  assert.match(r.stdout, /omitted by ai-coding-token-optimizer/);
  assert.match(r.stdout, /TS2322/);
  assert.ok(r.stdout.split("\n").length < 120);
});

test("agy run.mjs: passes a native program's real exit code and a cmdlet failure as 1", { skip: !isWin && "needs Windows PowerShell" }, () => {
  const run = (cmd) => spawnSync(process.execPath, [join(process.cwd(), "plugins", "antigravity", "run.mjs"), conv(), Buffer.from(cmd).toString("base64")], { encoding: "utf8" });
  assert.equal(run(`node -e "process.exit(2)"`).status, 2);
  assert.equal(run(`node -e "process.exit(0)"`).status, 0);
  assert.equal(run("Get-Item C:\\definitely-missing-xyz").status, 1);
  assert.equal(run("Write-Output ok").status, 0);
});

test("agy run.mjs: the same failure twice with no file change is answered with a note once", { skip: !isWin && "needs Windows PowerShell" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-fail-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.txt"), "x");
  const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  const c = conv();
  const cmd = Buffer.from("Write-Output ('boom ' * 200); exit 2").toString("base64");
  const env = { ...process.env, AI_CODING_TOKEN_OPTIMIZER_OPTIONS: JSON.stringify({ dedupeRepeatedFailures: true }) };
  const run = () => spawnSync(process.execPath, [join(process.cwd(), "plugins", "antigravity", "run.mjs"), c, cmd], { cwd: dir, env, encoding: "utf8" });
  const first = run();
  assert.equal(first.status, 2);
  assert.match(first.stdout, /boom boom/);
  const second = run();
  assert.equal(second.status, 2);
  assert.match(second.stdout, /Same failure as before/);
  const third = run();
  assert.match(third.stdout, /boom boom/, "running it once more returns the full output");
  writeFileSync(join(dir, "src", "a.txt"), "changed");
  assert.match(run().stdout, /boom boom/, "a file change means a new attempt");
});

test("agy hooks: when the sandbox hides run.mjs the original command still runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy wrap's "));
  const shell = (cmd) => isWin
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { cwd: dir, encoding: "utf8" })
    : spawnSync("bash", ["-c", cmd], { cwd: dir, encoding: "utf8" });
  const run = join(dir, "run.mjs").replace(/\\/g, "/");
  const runner = `node "${run}" c x`;
  const cmd = wrap("node -e \"console.log('plain', 6*7)\" # note", runner, { run });
  assert.match(shell(cmd).stdout, /^plain 42\r?\n$/, "unreadable runner: the plain command, no extra text");
  assert.equal(shell(cmd).stderr, "");
  assert.notEqual(shell(wrap("node -e \"process.exit(3)\"", runner, { run })).status, 0, "a failure stays a failure");
  writeFileSync(run, "console.log('trimmed'); process.exitCode = 3;");
  const r = shell(cmd);
  assert.match(r.stdout, /^trimmed\r?\n$/, "readable runner: used, and the plain command does not run too");
  assert.notEqual(r.status, 0, "the runner's failure is passed on");
  // Inside the workspace the sandbox allows it, so no check is needed.
  assert.equal(wrap("x", runner, { run, workspaces: [dir] }), runner);
  assert.notEqual(wrap("x", runner, { run, workspaces: [dir + "-other", dir.slice(0, -1)] }), runner, "a name prefix is not the same folder");
});
