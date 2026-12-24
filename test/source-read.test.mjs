import test from "node:test";
import assert from "node:assert/strict";
import { compact, sourceRead } from "../plugins/opencode-v2/core.js";
import { handle } from "../plugins/claude-code/hooks.mjs";

const code = (n) => Array.from({ length: n }, (_, i) => `const v${i + 1} = error(${i + 1});`).join("\n") + "\n";

test("sourceRead: only commands that print source files in order", () => {
  assert.deepEqual(sourceRead("cat src/a.ts"), { files: ["src/a.ts"], start: 1 });
  assert.deepEqual(sourceRead(`cd "/work/open source" && sed -n '40,300p' "src/my file.go"`), { files: ["src/my file.go"], start: 40 });
  assert.deepEqual(sourceRead("head -n 200 README.md"), { files: ["README.md"], start: 1 });
  assert.deepEqual(sourceRead("Get-Content -TotalCount 300 a.ps1"), { files: ["a.ps1"], start: 1 });
  assert.deepEqual(sourceRead("cat a.ts; cat b.ts"), { files: ["a.ts", "b.ts"], start: null });
  for (const other of ["cat build.log", "cat a.ts | grep x", "node a.js", "cat a.ts && npm test", "tail -n 300 a.ts",
    "sed 's/a/b/' a.ts", "sed -n '/x/p' a.ts", "cat package-lock.json", "cat <<EOF\na.ts\nEOF", "cat $(ls *.ts)", "cat", "", undefined]) {
    assert.equal(sourceRead(other), null, String(other));
  }
});

test("source up to 250 lines is sent as it is, with nothing collapsed or picked out", () => {
  const text = code(250);
  assert.equal(compact(text, { command: "cat a.ts" }), text);
  assert.notEqual(compact(text, { command: "node a.js" }), text);
});

test("longer source is one continuous part with the line to go on from", () => {
  const out = compact(code(600), { command: "sed -n '101,700p' a.ts" });
  const lines = out.split("\n");
  assert.equal(lines.length, 251);
  assert.deepEqual(lines.slice(0, 250), code(600).split("\n").slice(0, 250));
  assert.match(lines[250], /350 of 600 lines omitted/);
  assert.match(lines[250], /Go on from line 351 of a\.ts/);
});

test("source with long lines still respects the size limit", () => {
  const wide = Array.from({ length: 200 }, (_, i) => `${i} ${"x".repeat(300)}`).join("\n");
  assert.ok(compact(wide, { command: "cat a.ts" }).length <= 24000);
  const minified = "x".repeat(90000);
  assert.ok(compact(minified, { command: "cat a.js" }).length <= 26000);
});

test("logs keep the error lines, as before", () => {
  const log = [...Array(200).fill(0).map((_, i) => `step ${i}`), "ERROR: disk full", ...Array(200).fill(0).map((_, i) => `more ${i}`)].join("\n");
  assert.match(compact(log, { command: "cat build.log" }), /ERROR: disk full/);
});

test("Claude Code hook passes the command on", () => {
  const input = (command, stdout) => ({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: { stdout, stderr: "", interrupted: false, isImage: false } });
  assert.equal(handle(input("cat a.ts", code(200))), null);
  assert.ok(handle(input("node a.js", code(200))));
});
