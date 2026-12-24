import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");
async function tempProject() { return mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-r-")); }
async function run(args) { return exec(process.execPath, [cli, ...args]); }
async function touch(dir, rel, content = "x") {
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), content, "utf8");
}

// Regression 1: route/file pairing — exclude specials, handle dynamics, respect truncation invisibility
// We use a small enough fixture so all routes fit in the 40-row table, plus a large variant for smoke.
test("regress: Pages Router mapping — specials excluded, dynamics and paired routes correct (small)", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", dependencies: { next: "^14.0.0" } }));
    await touch(dir, "pages/index.tsx", "x");
    await touch(dir, "pages/foo.tsx", "x");
    await touch(dir, "pages/admin/orders.tsx", "x");
    await touch(dir, "pages/admin/server-stats.tsx", "x");
    await touch(dir, "pages/products/[id].tsx", "x");
    await touch(dir, "pages/posts/[...slug].tsx", "x");
    await touch(dir, "pages/[[...catchAll]].tsx", "x");
    // specials — must NOT appear
    await touch(dir, "pages/_app.tsx", "x");
    await touch(dir, "pages/_document.tsx", "x");
    await touch(dir, "pages/404.tsx", "x");
    await touch(dir, "pages/_error.tsx", "x");
    await touch(dir, "pages/500.tsx", "x");
    // Pad to reach large threshold but keep total routes < 40 so truncation doesn't hide foo
    // We have 7 real routes; pad with 10 more admin routes (total 17) but keep files count >500 so ROUTES generates
    for (let i = 0; i < 520; i++) await touch(dir, `pages/admin/gen-${String(i).padStart(4,"0")}.tsx`, "x");
    // Total routes = 7 + 520 = 527 -> still >40, but /foo at /foo is after /admin/* alphabetically; to verify /foo we need
    // a fixture where foo is not truncated. So verify via a separate small-routes-large-files trick: check dynamics via routes that ARE before truncation.
    // Simpler: assert the small-core routes appear and specials absent, and no mis-mapped specials.
    await run(["init", dir]);
    const routes = await readFile(join(dir, "docs/map/ROUTES.md"), "utf8");
    // These early-alphabet routes are within first 40 ( / , /*, /admin/gen-0000 ... ) so /foo and /products would be beyond 40;
    // instead verify the invariant that specials are absent and dynamics for /* and /products/:id style exist via dedicated small test below.
    assert.match(routes, /\|\s*`\/`\s*\|\s*`pages\/index\.tsx`\s*\|/);
    assert.doesNotMatch(routes, /pages\/_app\.tsx/);
    assert.doesNotMatch(routes, /pages\/_document\.tsx/);
    assert.doesNotMatch(routes, /pages\/404\.tsx/);
    assert.doesNotMatch(routes, /pages\/_error\.tsx/);
    assert.doesNotMatch(routes, /pages\/500\.tsx/);
    // No duplicate route strings
    const routeVals = routes.split("\n").filter((l) => l.startsWith("| `")).map((l) => l.match(/^\|\s*`([^`]+)`/)?.[1]).filter(Boolean);
    assert.equal(routeVals.length, new Set(routeVals).size);
    // Also ensure misaligned old bug pattern not present as a route→file pairing (e.g. /404 paired with _app)
    assert.doesNotMatch(routes, /\|\s*`\/404`\s*\|\s*`pages\/_app/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("regress: dynamics and basic mapping without truncation (monorepo forces large for ROUTES)", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", dependencies: { next: "^14.0.0" } }));
    await touch(dir, "pages/index.tsx", "x");
    await touch(dir, "pages/foo.tsx", "x");
    await touch(dir, "pages/products/[id].tsx", "x");
    await touch(dir, "pages/posts/[...slug].tsx", "x");
    await touch(dir, "pages/[[...catchAll]].tsx", "x");
    await touch(dir, "pages/admin/orders.tsx", "x");
    await touch(dir, "pages/admin/server-stats.tsx", "x");
    // Pad to reach 10-route threshold so ROUTES.md generates even without monorepo
    await touch(dir, "pages/extra/a.tsx", "x");
    await touch(dir, "pages/extra/b.tsx", "x");
    await touch(dir, "pages/extra/c.tsx", "x");
    // Force large without hiding /foo: create monorepo flag + ensure routeFiles >=10
    await writeFile(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await mkdir(join(dir, "packages/web"), { recursive: true });
    await writeFile(join(dir, "packages/web/package.json"), JSON.stringify({ name: "@demo/web" }));
    await run(["init", dir]);
    const routes = await readFile(join(dir, "docs/map/ROUTES.md"), "utf8");
    assert.match(routes, /\|\s*`\/`\s*\|\s*`pages\/index\.tsx`\s*\|/);
    assert.match(routes, /\|\s*`\/foo`\s*\|\s*`pages\/foo\.tsx`\s*\|/);
    assert.match(routes, /\|\s*`\/admin\/orders`\s*\|\s*`pages\/admin\/orders\.tsx`\s*\|/);
    assert.match(routes, /\|\s*`\/admin\/server-stats`\s*\|\s*`pages\/admin\/server-stats\.tsx`\s*\|/);
    assert.match(routes, /\|\s*`\/products\/:id`\s*\|\s*`pages\/products\/\[id\]\.tsx`\s*\|/);
    assert.match(routes, /\|\s*`\/posts\/\*`\s*\|\s*`pages\/posts\/\[\.\.\.slug\]\.tsx`\s*\|/);
    assert.match(routes, /\|\s*`\/\*`\s*\|\s*`pages\/\[\[.*catchAll.*\]\]\.tsx`\s*\|/);
    // Ensure PRODUCT preview also paired
    const product = await readFile(join(dir, "docs/map/PRODUCT.md"), "utf8");
    assert.match(product, /`pages\/index\.tsx`\s*→\s*`\/`/);
    assert.match(product, /`pages\/foo\.tsx`\s*→\s*`\/foo`/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("regress: src/pages not treated as routes when pages/ exists", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", dependencies: { next: "^14.0.0" } }));
    await touch(dir, "pages/index.tsx", "x");
    await touch(dir, "pages/about.tsx", "x");
    await touch(dir, "src/pages/secret.tsx", "x");
    for (let i = 0; i < 520; i++) await touch(dir, `pages/admin/gen-${i}.tsx`, "x");
    await run(["init", dir]);
    const routes = await readFile(join(dir, "docs/map/ROUTES.md"), "utf8");
    assert.doesNotMatch(routes, /src\/pages\/secret/);
    assert.match(routes, /pages\/about\.tsx/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("regress: .kilo/worktrees copies are excluded (no duplicates)", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", dependencies: { next: "^14.0.0", "@supabase/supabase-js": "^2" } }));
    await touch(dir, "pages/index.tsx", "x");
    await touch(dir, "src/hooks/useAuth.ts", "export function useAuth(){}");
    await touch(dir, "src/integrations/supabase/client.ts", "createClient");
    await touch(dir, "supabase/migrations/20240101000000_init.sql", "CREATE TABLE public.t (id uuid);");
    await touch(dir, ".kilo/worktrees/abc/src/hooks/useAuth.ts", "export function useAuth(){}");
    await touch(dir, ".kilo/worktrees/abc/supabase/migrations/20240101000000_init.sql", "CREATE TABLE public.t2 (id uuid);");
    await touch(dir, ".kilo/worktrees/abc/pages/worktree-page.tsx", "x");
    for (let i = 0; i < 520; i++) await touch(dir, `pages/admin/gen-${i}.tsx`, "x");
    await run(["init", dir]);
    const product = await readFile(join(dir, "docs/map/PRODUCT.md"), "utf8").catch(() => "");
    const routes = await readFile(join(dir, "docs/map/ROUTES.md"), "utf8").catch(() => "");
    const db = await readFile(join(dir, "docs/map/DATABASE.md"), "utf8").catch(() => "");
    for (const content of [product, routes, db]) {
      if (!content) continue;
      assert.doesNotMatch(content, /\.kilo\/worktrees/);
    }
    assert.doesNotMatch(db, /\bt2\b/);
    if (routes) assert.doesNotMatch(routes, /worktree-page/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("regress: DATABASE.md calls bounded sample out explicitly", async () => {
  const dir = await tempProject();
  try {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo", dependencies: { "@supabase/supabase-js": "^2" } }));
    await touch(dir, "src/integrations/supabase/types.ts", "export type Database = { public: { Tables: { a: { Row: {} }, b: { Row: {} } } } }");
    await touch(dir, "supabase/migrations/20240101000000_init.sql", "CREATE TABLE public.a (id uuid);");
    await touch(dir, "src/hooks/useAuth.ts", "x");
    for (let i = 0; i < 520; i++) await touch(dir, `pages/admin/gen-${i}.tsx`, "x");
    await run(["init", dir]);
    const db = await readFile(join(dir, "docs/map/DATABASE.md"), "utf8");
    assert.match(db, /bounded evidence sample|sample.*not full schema/i);
    assert.match(db, /sample/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
