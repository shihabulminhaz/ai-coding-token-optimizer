import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");

async function tempProject() {
  return mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-"));
}
async function run(args, options = {}) {
  return exec(process.execPath, [cli, ...args], options);
}

test("profile detects a small project", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, "README.md"), "# Demo\n");
    const { stdout } = await run(["profile", dir]);
    assert.match(stdout, /"size": "small"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init creates an inline setup without overwriting existing AGENTS.md", async () => {
  const dir = await tempProject();
  try {
    const original = "# Existing rules\n";
    await writeFile(join(dir, "AGENTS.md"), original);
    const { stdout } = await run(["init", dir, "--yes"]);
    assert.match(stdout, /Updated existing AGENTS.md/);
    const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
    assert.match(agents, /Existing rules/);
    assert.match(agents, /ai-coding-token-optimizer:start/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init is idempotent and does not duplicate the marker block", async () => {
  const dir = await tempProject();
  try {
    await run(["init", dir]);
    const first = await readFile(join(dir, "AGENTS.md"), "utf8");
    await run(["init", dir]);
    const second = await readFile(join(dir, "AGENTS.md"), "utf8");
    assert.equal(second, first);
    assert.equal((second.match(/ai-coding-token-optimizer:start/g) || []).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init creates a primary map for a medium project", async () => {
  const dir = await tempProject();
  try {
    for (let i = 0; i < 205; i++) await writeFile(join(dir, `file-${i}.txt`), "x");
    await run(["init", dir]);
    const map = await readFile(join(dir, "docs", "map", "PRODUCT.md"), "utf8");
    assert.match(map, /Product Map/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("monorepo gets package maps and a real source router", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await mkdir(join(dir, "packages"), { recursive: true });
    await mkdir(join(dir, "packages", "web"), { recursive: true });
    await writeFile(join(dir, "packages", "web", "package.json"), JSON.stringify({ name: "@demo/web" }));
    await mkdir(join(dir, "src"));
    await run(["init", dir]);
    const map = await readFile(join(dir, "docs", "map", "PRODUCT.md"), "utf8");
    const pkgMap = await readFile(join(dir, "docs", "map", "packages", "web.md"), "utf8");
    assert.match(map, /src\//);
    assert.match(pkgMap, /@demo\/web/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("existing CLAUDE.md receives optimizer and AGENTS.md remains untouched", async () => {
  const dir = await tempProject();
  try {
    const original = "# Claude rules\n";
    await writeFile(join(dir, "CLAUDE.md"), original);
    await run(["init", dir]);
    assert.equal(await stat(join(dir, "AGENTS.md")).catch(() => null), null);
    const claude = await readFile(join(dir, "CLAUDE.md"), "utf8");
    assert.match(claude, /Claude rules/);
    assert.match(claude, /ai-coding-token-optimizer:start/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dry-run makes no changes", async () => {
  const dir = await tempProject();
  try {
    const { stdout } = await run(["init", dir, "--dry-run"]);
    assert.match(stdout, /dry-run/);
    assert.equal(await stat(join(dir, "AGENTS.md")).catch(() => null), null);
    assert.equal(await stat(join(dir, ".ai-coding-token-optimizer.json")).catch(() => null), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uninstall preserves user edits to installer-created files", async () => {
  const dir = await tempProject();
  try {
    await run(["init", dir]);
    const agentsPath = join(dir, "AGENTS.md");
    await writeFile(agentsPath, (await readFile(agentsPath, "utf8")) + "\n# User edit\n");
    await run(["uninstall", dir, "--yes"]);
    const agents = await readFile(agentsPath, "utf8");
    assert.match(agents, /User edit/);
    assert.doesNotMatch(agents, /ai-coding-token-optimizer:start/);
    assert.equal(await stat(join(dir, ".ai-coding-token-optimizer.json")).catch(() => null), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uninstall never follows unsafe manifest paths", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, ".ai-coding-token-optimizer.json"), JSON.stringify({
      version: "2.1.0",
      managed: ["../outside.txt"],
      createdState: { "../outside.txt": { sha256: "x" } },
      modifiedEntries: [],
      entry: "AGENTS.md"
    }));
    const { stdout } = await run(["uninstall", dir, "--yes"]);
    assert.match(stdout, /skipped unsafe path/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
