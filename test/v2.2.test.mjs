import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "bin", "optimizer.mjs");

async function tempProject() { return mkdtemp(join(tmpdir(), "ai-coding-token-optimizer-v22-")); }
async function run(args, opts = {}) { return exec(process.execPath, [cli, ...args], opts); }
async function mksuper(dir, rel, content = "x") {
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), content, "utf8");
}

// --- Helpers to make small vs large fixtures ---
async function makeNextSupabaseFixture(dir) {
  // package.json with Next + Supabase
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: "demo",
    dependencies: { next: "^14.0.0", react: "^18.0.0", "@supabase/supabase-js": "^2.0.0" }
  }), "utf8");
  await mksuper(dir, "supabase/config.toml", 'project_id="demo"');
  await mksuper(dir, "supabase/migrations/20240101000000_init.sql", `
CREATE TYPE public.app_role AS ENUM ('admin','moderator');
CREATE TABLE public.products (id uuid primary key, name text);
CREATE TABLE public.orders (id uuid primary key, user_id uuid);
CREATE TABLE public.user_roles (user_id uuid, role public.app_role);
CREATE FUNCTION public.has_role(_user_id uuid, _role public.app_role) RETURNS boolean LANGUAGE sql AS $$ SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id=_user_id AND role=_role) $$;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY "allow_admin" ON public.orders FOR SELECT USING (public.has_role(auth.uid(), 'admin'));
`);
  await mksuper(dir, "supabase/migrations/20240102000000_second.sql", `CREATE TABLE public.coupons (id uuid primary key);`);
  await mksuper(dir, "supabase/functions/products-api/index.ts", `import { serve } from "std"; serve(()=>new Response("ok"))`);
  await mksuper(dir, "supabase/functions/create-order/index.ts", `serve(()=>{})`);
  await mksuper(dir, "src/integrations/supabase/client.ts", `import { createClient } from '@supabase/supabase-js'; export const supabase = createClient("u","k"); export type Database = { public: { Tables: { products: { Row: { id: string } } } } }`);
  await mksuper(dir, "src/integrations/supabase/types.ts", `export type Database = { public: { Tables: { products: { Row: { id: string } }, orders: { Row: { id: string } }, coupons: { Row: { id: string } } } } }`);
  await mksuper(dir, "src/hooks/useAuth.ts", `export type UserRole='admin'|null; export function useAuth(){ return { isAdmin:true } }`);
  await mksuper(dir, "src/hooks/useProducts.ts", `export function useProducts(){}`);
  await mksuper(dir, "src/components/ProductCard.tsx", `export function ProductCard(){}`);
  await mksuper(dir, "src/services/productService.ts", `export async function listProducts(){}`);
  // pages
  await mksuper(dir, "pages/index.tsx", `export default function Home(){}`);
  await mksuper(dir, "pages/auth.tsx", `export default function Auth(){}`);
  // Pad to large (>500 files) so ROUTES.md and API.md logic triggers
  for (let i = 0; i < 520; i++) await mksuper(dir, `pages/admin/gen-${i}.tsx`, `export default function P${i}(){}`);
}

async function makeSmallFixture(dir) {
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "tiny" }), "utf8");
  await mksuper(dir, "README.md", "# tiny");
  await mksuper(dir, "src/index.ts", `export const x=1`);
}

// - Needs fixtures -


test("v2.2: small fixture stays minimal (no extra maps)", async () => {
  const dir = await tempProject();
  try {
    await makeSmallFixture(dir);
    await run(["init", dir]);
    const prod = await readFile(join(dir, "docs", "map", "PRODUCT.md"), "utf8").catch(() => "");
    // small= no PRODUCT.md OR if monorepo logic, but small without monorepo => no PRODUCT.md
    // For tiny project files<=200 => size small => should NOT create PRODUCT.md
    assert.equal(prod, "", "small project should not create docs/map/PRODUCT.md");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v2.2: Next.js+Supabase large fixture generates evidence-based maps", async () => {
  const dir = await tempProject();
  try {
    await makeNextSupabaseFixture(dir);
    await run(["init", dir]);
    const product = await readFile(join(dir, "docs/map/PRODUCT.md"), "utf8");
    const db = await readFile(join(dir, "docs/map/DATABASE.md"), "utf8");
    const auth = await readFile(join(dir, "docs/map/AUTH.md"), "utf8");
    const routes = await readFile(join(dir, "docs/map/ROUTES.md"), "utf8").catch(() => "");
    const api = await readFile(join(dir, "docs/map/API.md"), "utf8").catch(() => "");

    // PRODUCT.md must contain stack + evidence
    assert.match(product, /Next\.js/);
    assert.match(product, /Supabase/);
    assert.match(product, /supabase\/migrations/);
    assert.match(product, /src\/hooks\/useAuth/);

    // DATABASE.md must contain tables extracted
    assert.match(db, /products|orders|coupons/);
    assert.match(db, /supabase\/migrations/);
    assert.match(db, /supabase\/functions/);

    // AUTH.md must contain roles + protected routes + helpers
    assert.match(auth, /useAuth|providers|Entry points/i);
    // should mention protected routes or admin
    assert.match(auth, /admin|protected/i);
    // should mention RLS or has_role
    assert.match(auth, /has_role|RLS/i);

    // ROUTES.md generated for large
    assert.ok(routes.length > 0, "ROUTES.md should exist for large");
    assert.match(routes, /\/.*pages\/admin/i);

    // API.md generated (supabase functions count >=2, but threshold is 5 total — we have 2 functions; need 5 to trigger. So ensure either present or explain.
    // In this fixture apiTotal=2 <5 so API.md not required. Don't fail if missing, but if present assert content.
    if (api) assert.match(api, /supabase\/functions/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v2.2: generic placeholders are upgraded (v2.1 -> v2.2 migration)", async () => {
  const dir = await tempProject();
  try {
    await makeNextSupabaseFixture(dir);
    // Simulate v2.1 install: write generic DATABASE.md
    await run(["init", dir]);
    // Now corrupt DATABASE.md to generic placeholder to simulate v2.1 file still tracked as managed
    // But first capture managed hash, then overwrite with generic
    const dbPath = join(dir, "docs/map/DATABASE.md");
    const generic = "# Database Map\n\nDocument tables, schema/migrations, functions, and RLS locations after inspecting actual source. Never store connection strings or secrets here.\n";
    await writeFile(dbPath, generic, "utf8");
    // Remove manifest stored hash to simulate untracked generic (new v2.2 should migrate it)
    // Actually re-run init should migrate generic placeholder even if untracked: do rm manifest and re-init
    await rm(join(dir, ".ai-coding-token-optimizer.json"), { force: true });
    await writeFile(join(dir, ".ai-coding-token-optimizer.json"), JSON.stringify({ version:"2.1.0", managed:["docs/map/DATABASE.md"], createdState:{}, modifiedEntries:[], entry:"AGENTS.md", profile:{files:600,size:"large",monorepo:false,packages:[],packageJson:true,db:true,auth:true,operations:false,content:false,generated:false} }), "utf8");
    await run(["init", dir]);
    const upgraded = await readFile(dbPath, "utf8");
    assert.doesNotMatch(upgraded, /Document tables, schema\/migrations/);
    assert.match(upgraded, /Migrations|Tables/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v2.2: secrets are never emitted in maps", async () => {
  const dir = await tempProject();
  try {
    await makeNextSupabaseFixture(dir);
    await mksuper(dir, ".env.local", "SUPABASE_SERVICE_ROLE_KEY=super-secret-12345\nNEXT_PUBLIC_SUPABASE_URL=https://xxx.supabase.co\nPRIVATE_KEY=-----BEGIN PRIVATE KEY-----\n");
    await mksuper(dir, ".env", "SECRET_TOKEN=abc123");
    await mksuper(dir, "supabase/functions/secret/index.ts", `const key="super-secret-12345"`);
    await run(["init", dir]);
    const product = await readFile(join(dir, "docs/map/PRODUCT.md"), "utf8").catch(() => "");
    const db = await readFile(join(dir, "docs/map/DATABASE.md"), "utf8").catch(() => "");
    const auth = await readFile(join(dir, "docs/map/AUTH.md"), "utf8").catch(() => "");
    for (const content of [product, db, auth]) {
      assert.doesNotMatch(content, /super-secret-12345/);
      assert.doesNotMatch(content, /BEGIN PRIVATE KEY/);
      // .env paths should not appear
      assert.doesNotMatch(content, /\.env\.local/);
      assert.doesNotMatch(content, /\.env(?!\.example)/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v2.2: deterministic output (two runs identical)", async () => {
  const dir = await tempProject();
  try {
    await makeNextSupabaseFixture(dir);
    await run(["init", dir]);
    const first = await readFile(join(dir, "docs/map/PRODUCT.md"), "utf8");
    const firstDb = await readFile(join(dir, "docs/map/DATABASE.md"), "utf8");
    await run(["init", dir]);
    const second = await readFile(join(dir, "docs/map/PRODUCT.md"), "utf8");
    const secondDb = await readFile(join(dir, "docs/map/DATABASE.md"), "utf8");
    assert.equal(second, first);
    assert.equal(secondDb, firstDb);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v2.2: preserves user edits to managed files (pristine vs edited logic)", async () => {
  const dir = await tempProject();
  try {
    await makeNextSupabaseFixture(dir);
    await run(["init", dir]);
    const prodPath = join(dir, "docs/map/PRODUCT.md");
    const original = await readFile(prodPath, "utf8");
    await writeFile(prodPath, original + "\n# My custom section\nCustom notes here.\n", "utf8");
    await run(["init", dir]);
    const after = await readFile(prodPath, "utf8");
    assert.match(after, /My custom section/);
    assert.match(after, /Custom notes here/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v2.2: dry-run makes no changes", async () => {
  const dir = await tempProject();
  try {
    await makeNextSupabaseFixture(dir);
    const { stdout } = await run(["init", dir, "--dry-run"]);
    assert.match(stdout, /dry-run/);
    const hasManifest = await readFile(join(dir, ".ai-coding-token-optimizer.json"), "utf8").catch(() => null);
    assert.equal(hasManifest, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v2.2: WordPress/PHP detection produces sensible PRODUCT map", async () => {
  const dir = await tempProject();
  for (let i = 0; i < 210; i++) await mksuper(dir, `wp-content/file-${i}.txt`, "x");
  try {
    await mksuper(dir, "wp-config.php", "<?php // config");
    await mksuper(dir, "wp-content/themes/mytheme/index.php", "<?php");
    await mksuper(dir, "composer.json", "{}");
    await run(["init", dir]);
    const product = await readFile(join(dir, "docs/map/PRODUCT.md"), "utf8");
    assert.match(product, /WordPress/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
