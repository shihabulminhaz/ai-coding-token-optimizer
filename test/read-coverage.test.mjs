import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { deliveredReadRange } from "../plugins/opencode-v2/core.js";
import { createPlugin } from "../plugins/opencode-v2/server.js";
import { AiCodingTokenOptimizer as Kilo } from "../plugins/kilo/ai-coding-token-optimizer.js";

const lines = (count) => Array.from({ length: count }, (_, i) => `${i + 1}: stable source contents for coverage`).join("\n");
const unchanged = /unchanged since you read/;

async function fixture(host, fn) {
  const directory = await mkdtemp(resolve(import.meta.dirname, "../.bench-read-"));
  const file = join(directory, "source.txt");
  const hooks = {};
  let push, id = 0;
  const events = { [Symbol.asyncIterator]: () => ({ next: () => new Promise((r) => { push = r; }) }) };
  try {
    await writeFile(file, lines(2000));
    if (host === "Kilo") Object.assign(hooks, await Kilo({ directory }));
    else await createPlugin().setup({
      location: { directory },
      tool: { hook: async (name, cb) => { hooks[name] = cb; } },
      event: { subscribe: () => events },
    });
    const begin = async (args = {}, sessionID = "s", tool = "read") => {
      const e = { tool, sessionID, id: String(++id), callID: String(id), input: { path: file, offset: 0, limit: 500, ...args } };
      if (host === "Kilo") {
        const output = { args: e.input };
        await hooks["tool.execute.before"](e, output);
        e.args = output.args;
      } else await hooks["execute.before"](e);
      return e;
    };
    const finish = async (e, text = lines(500), metadata = {}, status = "completed") => {
      if (host === "Kilo") {
        const output = { output: text, metadata };
        await hooks["tool.execute.after"](e, output);
        return output.output;
      }
      const result = { content: [{ type: "text", text }], output: { output: text, ...metadata } };
      await hooks["execute.after"]({ ...e, status, result });
      assert.equal(result.content[0].text, result.output.output, "visible and structured output agree");
      return result.content[0].text;
    };
    const read = async (args = {}, text = lines(500), metadata = {}, sessionID = "s") => finish(await begin(args, sessionID), text, metadata);
    const reset = async (sessionID = "s") => {
      const event = { type: host === "Kilo" ? "session.compacted" : "session.compaction.ended", properties: { sessionID } };
      if (host === "Kilo") await hooks.event({ event });
      else { push({ value: event, done: false }); await new Promise(setImmediate); }
    };
    await fn({ file, begin, finish, read, reset });
  } finally {
    if (push) push({ done: true });
    await rm(directory, { recursive: true, force: true });
  }
}

test("delivered ranges: only standalone host notices count as truncation", () => {
  const pending = { start: 1000, end: 1500 };
  for (const text of [
    'console.log("truncated output");',
    'const truncated = true; // line 1100',
    '1001: const notice = "[Output truncated. Continue reading with offset: 1250]";',
    '1001: // (Output truncated. Read beyond line 1250)',
  ]) assert.deepEqual(deliveredReadRange(text, pending), { paged: false, end: 1500 });
  for (const notice of [
    "[Output truncated. Continue reading with offset: 1250]",
    "(Output truncated at 50000 bytes. Use 'offset' parameter to read beyond line 1250)",
    "(Output truncated. Read beyond line 1250)",
  ]) {
    assert.deepEqual(deliveredReadRange(lines(250) + "\n" + notice + "\n</file>", pending), { paged: true, end: 1250 });
    assert.deepEqual(deliveredReadRange("1001: one long line " + "x".repeat(3000) + "\n" + notice, pending), { paged: true, end: null });
  }
});

for (const host of ["Kilo", "OpenCode"]) {
  test(`${host}: default/zero offsets cannot join overlapping 1-based reads into unseen coverage`, () => fixture(host, async ({ read, reset }) => {
    for (const offset of [undefined, 0]) {
      await reset();
      await read({ offset, limit: 250 }, lines(250)); // Host returns lines 1-250.
      await read({ offset: 250, limit: 250 }, lines(250)); // Lines 250-499, not 251-500.
      assert.equal(await read({ offset, limit: 500 }), lines(500), "line 500 was not delivered");
    }
  }));

  test(`${host}: real 1-based adjacent pages cover a default-offset reread and preserve the escape`, () => fixture(host, async ({ read }) => {
    const page = (next) => lines(250) + `\n[Output truncated. Continue reading with offset: ${next}]`;
    await read({ offset: undefined, limit: 250 }, page(251), { truncated: true });
    await read({ offset: 251, limit: 250 }, page(501), { truncated: true });
    const text = lines(500) + "\n[Output truncated. Continue reading with offset: 501]";
    assert.match(await read({ offset: undefined }, text, { truncated: true }), unchanged);
    assert.equal(await read({ offset: undefined }, text, { truncated: true }), text);
  }));

  test(`${host}: adjacent delivered ranges cover a larger reread, with an explicit-reread escape`, () => fixture(host, async ({ read }) => {
    await read({ offset: 251, limit: 250 }, lines(250));
    await read({ offset: 0, limit: 250 }, lines(250));
    assert.match(await read(), unchanged);
    assert.equal(await read(), lines(500));
  }));

  test(`${host}: overlapping delivered ranges cover a reread but a one-line gap does not`, () => fixture(host, async ({ read }) => {
    await read({ offset: 0, limit: 300 });
    await read({ offset: 250, limit: 300 });
    assert.match(await read({ offset: 25, limit: 500 }), unchanged);
    await read({ offset: 1000, limit: 250 });
    await read({ offset: 1251, limit: 250 });
    assert.equal(await read({ offset: 1000, limit: 500 }), lines(500));
  }));

  test(`${host}: a literal truncated variable/string remains a complete, deduplicable read`, () => fixture(host, async ({ read }) => {
    const text = 'const truncated = false; console.log("truncated output");\n' + lines(500);
    await read({}, text);
    assert.match(await read({}, text), unchanged);
    assert.equal(await read({}, text), text);
  }));

  test(`${host}: real v2 bounded-page notices can cover a fully delivered reread`, () => fixture(host, async ({ read }) => {
    const page = (offset) => lines(250) + `\n[Output truncated. Continue reading with offset: ${offset}]`;
    await read({ offset: 0, limit: 250 }, page(251), { truncated: true });
    await read({ offset: 251, limit: 250 }, page(501), { truncated: true });
    const text = lines(500) + "\n[Output truncated. Continue reading with offset: 501]";
    assert.match(await read({}, text, { truncated: true }), unchanged);
    assert.equal(await read({}, text, { truncated: true }), text);
  }));

  test(`${host}: a paged prefix can contribute coverage, never its unseen tail`, () => fixture(host, async ({ read }) => {
    await read({ limit: 1000 }, lines(250), { truncated: true, next: 251 });
    await read({ offset: 251, limit: 250 }, lines(250));
    assert.match(await read(), unchanged);
    assert.equal(await read({ offset: 501, limit: 250 }), lines(500));
  }));

  test(`${host}: incomplete current pages and unbacked/unknown continuations are never suppressed`, () => fixture(host, async ({ read }) => {
    await read();
    for (const [text, metadata] of [
      [lines(250), { truncated: true, next: 250 }],
      [lines(500), { truncated: true }],
      ["x".repeat(3000), { next: 500 }],
      [lines(250) + "\n[Output truncated. Continue reading with offset: 250]", {}],
    ]) assert.equal(await read({}, text, metadata), text);
  }));

  test(`${host}: missing, empty and failed reads do not fill coverage gaps`, () => fixture(host, async ({ begin, finish, read }) => {
    await read({ limit: 250 }, lines(250));
    await read({ offset: 251, limit: 250 }, "");
    const pending = await begin({ offset: 251, limit: 250 });
    if (host === "OpenCode") await finish(pending, lines(250), {}, "error");
    else await finish(pending, undefined, { truncated: true });
    assert.equal(await read(), lines(500));
  }));

  test(`${host}: same-size same-mtime edits cannot combine different content fingerprints`, () => fixture(host, async ({ file, read }) => {
    const time = new Date("2025-01-01T00:00:00Z");
    await utimes(file, time, time);
    const original = await stat(file);
    await read({ limit: 250 }, lines(250));
    await writeFile(file, lines(2000).replaceAll("stable", "edited"));
    await utimes(file, original.atime, original.mtime);
    assert.equal((await stat(file)).mtimeMs, original.mtimeMs);
    assert.equal((await stat(file)).size, original.size);
    await read({ offset: 251, limit: 250 }, lines(250));
    assert.equal(await read(), lines(500));
  }));

  test(`${host}: expired coverage is not revived by a fresh adjacent range`, () => fixture(host, async ({ begin, read }) => {
    await read({ limit: 250 });
    for (let i = 0; i < 13; i++) await begin({}, "s", "grep");
    await read({ offset: 251, limit: 250 });
    assert.equal(await read(), lines(500));
  }));

  test(`${host}: wall-clock expiration applies to every contributing range`, () => fixture(host, async ({ read }) => {
    const now = Date.now;
    let clock = now();
    Date.now = () => clock;
    try {
      await read({ limit: 250 });
      clock += 10 * 60 * 1000 + 1;
      await read({ offset: 251, limit: 250 });
      assert.equal(await read(), lines(500));
    } finally { Date.now = now; }
  }));

  test(`${host}: coverage stays session-local and reset drops delivered and in-flight memory`, () => fixture(host, async ({ begin, finish, read, reset }) => {
    await read();
    assert.equal(await read({}, lines(500), {}, "other"), lines(500));
    const duplicate = await begin();
    await reset();
    assert.equal(await finish(duplicate), lines(500), "old pending suppression cannot survive a summary");
    assert.equal(await read(), lines(500), "old pending delivery cannot refill memory after a summary");
    const pending = await begin({ offset: 1000 });
    await reset(null);
    await finish(pending);
    assert.equal(await read({ offset: 1000 }), lines(500), "global reset also invalidates pending reads");
  }));

  test(`${host}: a before-hook awaiting fingerprint IO cannot refill reset memory`, () => fixture(host, async ({ begin, finish, read, reset }) => {
    const starting = begin(); // Paused at stat/readFile, before pending state is installed.
    await reset();
    await finish(await starting);
    assert.equal(await read(), lines(500));
  }));
}
