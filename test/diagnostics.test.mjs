import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const base = join(process.cwd(), "plugins", "opencode-v2");
const { compact } = await import(pathToFileURL(join(base, "core.js")).href);
const { extractDiagnostics, locationOf } = await import(pathToFileURL(join(base, "diagnostics.js")).href);

const noise = (n, tag) => Array.from({ length: n }, (_, i) => `[${tag}] processed module ${i} ok`);
const wrap = (block) => [...noise(100, "compile"), "", ...block, "", ...noise(100, "bundle")].join("\n");

const cases = {
  tsc: {
    block: ["src/session.ts(18,7): error TS2322: Type 'string' is not assignable to type 'number'.", "  The expected type comes from property 'expiresAt' which is declared here on type 'Session'"],
    keep: ["src/session.ts(18,7)", "property 'expiresAt'", "src/session.ts line 18"]
  },
  eslint: {
    block: ["/repo/src/session.ts", "  12:9  error  'refreshToken' is assigned a value but never used  no-unused-vars", "", "1 problem (1 error, 0 warnings)"],
    keep: ["/repo/src/session.ts", "12:9", "refreshToken"]
  },
  jest: {
    block: [" FAIL  test/session.test.ts", "  ● refresh token › rejects expiry", "    expect(received).toEqual(expected)", '    -   "status": "rejected",', '    +   "status": "accepted",', "      at Object.<anonymous> (test/session.test.ts:51:20)", "      at runTest (node_modules/jest-runner/build/index.js:91:3)"],
    keep: ["rejects expiry", '"status": "rejected"', '"status": "accepted"', "test/session.test.ts line 51", "internal stack frame"]
  },
  python: {
    block: ["Traceback (most recent call last):", '  File "/repo/src/session.py", line 42, in refresh', '    expires = payload["expires_at"]', "KeyError: 'expires_at'", "", "The above exception was the direct cause of the following exception:", "", "Traceback (most recent call last):", '  File "/repo/src/main.py", line 19, in handler', "RuntimeError: invalid refresh payload"],
    keep: ["KeyError: 'expires_at'", "RuntimeError: invalid refresh payload", "/repo/src/session.py line 42"]
  },
  powershell: {
    block: ["Get-Item : Cannot find path 'C:/nope/x.json' because it does not exist.", "At C:/repo/scripts/run.ps1:22 char:3", "+ Get-Item -LiteralPath $p -ErrorAction Stop", "    + CategoryInfo          : ObjectNotFound", "    + FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand"],
    keep: ["run.ps1:22 char:3", "FullyQualifiedErrorId", "C:/repo/scripts/run.ps1 line 22"]
  }
};

for (const [name, c] of Object.entries(cases)) {
  test(`diagnostics: ${name} block kept whole with a read hint, much smaller than raw`, () => {
    const raw = wrap(c.block);
    const out = compact(raw);
    for (const s of c.keep) assert.ok(out.includes(s), `${name}: missing ${s}\n${out}`);
    assert.match(out, /\[next: read only these ranges: /);
    assert.ok(out.length < raw.length / 3, `${name}: ${out.length} vs ${raw.length}`);
  });
}

test("diagnostics: identical blocks collapse; same failure in inline + summary form counts once", () => {
  const b = ["src/a.ts(3,1): error TS2304: Cannot find name 'x'."];
  const lines = [...noise(50, "a"), ...b, ...noise(50, "b"), ...b, ...noise(50, "c"), ...b];
  const blocks = extractDiagnostics(lines);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].repeats, 3);
  assert.match(compact(lines.join("\n")), /2 identical repeat/);
});

test("diagnostics: output without known blocks falls back to normal compaction; short output untouched", () => {
  const plain = noise(300, "x").join("\n");
  assert.match(compact(plain), /lines omitted by ai-coding-token-optimizer/);
  assert.equal(compact("ok\ndone"), "ok\ndone");
  assert.equal(compact(wrap(cases.tsc.block), { diagnostics: false }).includes("[next: read only"), false);
});

test("diagnostics: locations prefer project frames and accept file:// URLs", () => {
  const r = { type: "spec", body: "✖ t (1ms)\n  at TestContext.<anonymous> (file:///C:/repo/t.test.mjs:3:81)\n  at Test.run (node:internal/test_runner/test:1:1)" };
  assert.equal(locationOf(r).line, 3);
  const out = compact(wrap(["✖ rejects (0.6ms)", "  AssertionError: Expected values to be strictly equal:", "      at TestContext.<anonymous> (file:///C:/repo/t.test.mjs:3:81)", "      at Test.run (node:internal/test_runner/test:1402:25)"]));
  assert.match(out, /C:\\repo\\t\.test\.mjs line 3|C:\/repo\/t\.test\.mjs line 3/);
});
