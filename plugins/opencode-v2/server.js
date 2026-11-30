// ai-coding-token-optimizer — OpenCode 2.x server plugin.
// Load it by listing this DIRECTORY in opencode.json:
//   "plugins": ["E:/work/ai-coding-token-optimizer/plugins/opencode-v2"]
// or with options: "plugins": [{ "package": "<this dir>", "options": { "maxLines": 80 } }]
//
// shell tool:  blocks package installs/downloads (npm/pnpm/yarn/bun install|add|ci, npx of a package
//              that is not installed locally, pip/uv/poetry, winget/choco/scoop, Install-Module, ...)
//              and dev servers; builds are allowed unless blockBuild is set. Long output is compacted:
//              head + tail + error lines from the middle + a line count.
// other tools: output over otherMaxLines lines / maxChars characters is compacted the same way.
// read tool:   tiny ranges are widened to readMinLines, whole-file lock-file reads are refused, and an
//              unchanged range read again within a few calls returns a short note (reading it once more
//              returns the full text, so the agent never gets stuck).
// It never changes files. Per project, override with empty flag files in .opencode/ (or .kilo/):
//   allow-install, block-build, no-compact, no-read-guard.
// Optional activity log (numbers only, no output text): options.logFile = "<absolute path>.jsonl".
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { LOCK_FILE, blockedReason, commandDir, compact, ensureNodeModules, psFix, settings, toolMatcher } from "./core.js";

const READ_TOOLS = new Set(["read"]);
const SHELL_TOOLS = new Set(["shell", "bash"]);
const NEVER_COMPACT = new Set(["read", "edit", "write", "patch", "apply_patch", "multiedit", "todowrite", "todoread", "task"]);

function textOf(result) {
  if (!result) return "";
  if (Array.isArray(result.content)) return result.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n");
  return typeof result.content === "string" ? result.content : "";
}

// Rewrites the text the model sees (content parts) and the structured output's text field.
function mapText(result, fn) {
  let changed = false;
  if (typeof result?.content === "string") {
    const t = fn(result.content);
    if (t !== result.content) {
      result.content = t;
      changed = true;
    }
  }
  if (Array.isArray(result?.content)) {
    result.content = result.content.map((p) => {
      if (p?.type !== "text" || typeof p.text !== "string") return p;
      const t = fn(p.text);
      if (t !== p.text) changed = true;
      return t === p.text ? p : { ...p, text: t };
    });
  }
  const out = result?.output;
  if (out && typeof out === "object" && typeof out.output === "string") {
    const t = fn(out.output);
    if (t !== out.output) result.output = { ...out, output: t };
  }
  return changed;
}

export function createPlugin() {
  return {
    id: "ai-coding-token-optimizer",
    setup: async (ctx = {}) => {
      const cfg = settings(ctx.options);
      const root = ctx.location?.directory || process.cwd();
      const flag = (name) => existsSync(join(root, ".opencode", name)) || existsSync(join(root, ".kilo", name));
      const logFile = typeof ctx.options?.logFile === "string" && isAbsolute(ctx.options.logFile) ? ctx.options.logFile : null;
      const record = async (entry) => {
        if (!logFile) return;
        try {
          await mkdir(dirname(logFile), { recursive: true });
          await appendFile(logFile, JSON.stringify({ t: Date.now(), ...entry }) + "\n", "utf8");
        } catch {}
      };
      const drop = toolMatcher(ctx.options?.dropTools);
      if (drop && typeof ctx.tool?.transform === "function") {
        await ctx.tool.transform((editor) => {
          for (const t of editor.list()) if (drop(t.id) && !SHELL_TOOLS.has(t.id) && !NEVER_COMPACT.has(t.id)) editor.remove(t.id);
        });
      }
      if (cfg.fixPowerShell && typeof ctx.shell?.hook === "function") {
        await ctx.shell.hook("create.before", async (e) => {
          if (!/(powershell|pwsh)(\.exe)?$/i.test(String(e.shell || ""))) return;
          const fixed = psFix(e.command);
          if (fixed === e.command) return;
          e.command = fixed;
          await record({ kind: "ps-fixed" });
        });
      }
      const sessions = new Map();
      const pending = new Map();
      // After a compaction the earlier reads are only a summary: forget them, or the read guard would
      // answer "already in your context" for text that is gone (costing the agent an extra turn).
      if (typeof ctx.event?.subscribe === "function") {
        (async () => {
          try {
            for await (const ev of ctx.event.subscribe({ types: ["session.compaction.ended"] })) {
              const id = ev?.properties?.sessionID ?? ev?.data?.sessionID ?? ev?.sessionID;
              if (id) sessions.delete(id);
              else sessions.clear();
              await record({ kind: "reads-reset", session: id ?? null });
            }
          } catch {}
        })();
      }
      const state = (id) => {
        const key = id || "default";
        if (!sessions.has(key)) sessions.set(key, { calls: 0, reads: new Map(), noted: null });
        return sessions.get(key);
      };

      await ctx.tool.hook("execute.before", async (e) => {
        const s = state(e.sessionID);
        s.calls++;
        const input = e.input && typeof e.input === "object" ? e.input : null;
        if (!input) return;

        if (SHELL_TOOLS.has(e.tool)) {
          const allowInstall = flag("allow-install"); // lifts only the install/download rule
          const cwd = input.workdir || input.cwd || root;
          // A fresh worktree has no node_modules; borrow main's (same lockfile) before judging npx.
          let deps = null;
          if (cfg.linkNodeModules) {
            deps = ensureNodeModules(commandDir(input.command, cwd));
            if (deps === "linked") await record({ kind: "node-modules-linked", session: e.sessionID });
          }
          const why = blockedReason(input.command, {
            cwd,
            blockInstall: cfg.blockInstall && !allowInstall,
            blockDevServer: cfg.blockDevServer,
            blockBuild: cfg.blockBuild || flag("block-build")
          });
          if (!why) return;
          await record({ kind: "blocked", why, session: e.sessionID, agent: e.agent });
          if (deps === "linked" || deps === "present") {
            throw new Error(
              `Blocked by ai-coding-token-optimizer (${why}). node_modules is ready in this folder` +
                (deps === "linked" ? " (linked from the main checkout, identical lockfile)" : "") +
                ". Do not install anything: skip this step and run your check directly (for example `npx tsc --noEmit`)."
            );
          }
          if (deps === "lock-differs" || deps === "no-source") {
            throw new Error(
              `Blocked by ai-coding-token-optimizer (${why}). node_modules is missing here and cannot be borrowed (` +
                (deps === "lock-differs" ? "this branch's lockfile differs from main" : "no main checkout with node_modules") +
                "). Do not retry installs or npx: finish the code change, skip local typecheck/tests, and say in your report that dependencies must be installed by the owner (CI will still check the PR)."
            );
          }
          throw new Error(
            `Blocked by ai-coding-token-optimizer (${why}). Dependencies are already installed; do not install or download packages. ` +
              "Use what the project already has (for example `npx tsc --noEmit` or `npx eslint <changed files>`). " +
              "If the task truly needs a new package, stop and ask the user."
          );
        }

        if (READ_TOOLS.has(e.tool) && cfg.readGuard && !flag("no-read-guard")) {
          const filePath = input.path ?? input.filePath;
          if (typeof filePath !== "string") return;
          if (LOCK_FILE.test(filePath) && !Number.isFinite(input.limit)) {
            await record({ kind: "lockfile-read-blocked", session: e.sessionID });
            throw new Error(
              "Blocked by ai-coding-token-optimizer: lock files are huge and rarely useful whole. Search them for the package name instead, or read a small line range."
            );
          }
          if (cfg.readMaxLines > 0 && !(Number.isFinite(input.limit) && input.limit > 0)) {
            e.input = { ...input, limit: cfg.readMaxLines };
            await record({ kind: "read-capped", session: e.sessionID, toLines: cfg.readMaxLines });
          } else if (Number.isFinite(input.limit) && input.limit > 0 && input.limit < cfg.readMinLines) {
            e.input = { ...input, limit: cfg.readMinLines };
            await record({ kind: "read-widened", session: e.sessionID, fromLines: input.limit, toLines: cfg.readMinLines });
          }
          const args = e.input;
          const abs = isAbsolute(filePath) ? filePath : resolve(root, filePath);
          let mtimeMs;
          try {
            // File identity = mtime + size + content hash: an edit that keeps the timestamp and size
            // (tools restoring mtimes) must never be answered with "unchanged".
            const st = await stat(abs);
            const hash = st.size <= 4 * 1024 * 1024 ? createHash("sha1").update(await readFile(abs)).digest("hex") : "big";
            mtimeMs = `${st.mtimeMs}:${st.size}:${hash}`;
          } catch {
            return;
          }
          const start = Number.isFinite(args.offset) ? args.offset : 0;
          const end = start + (Number.isFinite(args.limit) && args.limit > 0 ? args.limit : 2000);
          const key = `${abs}|${start}|${end}`;
          const now = Date.now();
          const earlier = (s.reads.get(abs) || []).find(
            (r) => r.mtimeMs === mtimeMs && r.start <= start && r.end >= end && s.calls - r.call <= cfg.dedupeWithinCalls && now - r.at <= cfg.dedupeWithinMs
          );
          const asked = s.noted === key;
          s.noted = null;
          pending.set(e.id, { abs, start, end, mtimeMs, key, duplicate: Boolean(earlier) && !asked });
        }
      });

      await ctx.tool.hook("execute.after", async (e) => {
        if (e.status !== "completed" || !e.result) {
          pending.delete(e.id);
          return;
        }
        if (READ_TOOLS.has(e.tool)) {
          const p = pending.get(e.id);
          pending.delete(e.id);
          if (!p) return;
          const s = state(e.sessionID);
          const before = textOf(e.result).length;
          if (p.duplicate && before > cfg.minDedupeChars) {
            const note =
              `[ai-coding-token-optimizer] This range of the file is unchanged since you read it a few steps ago; that text is already in your context, so it was not sent again. ` +
              "If you no longer have it (for example after a summary), read the same range again and the full text will be returned.";
            e.result.content = [{ type: "text", text: note }];
            if (e.result.output && typeof e.result.output === "object" && typeof e.result.output.content === "string") {
              e.result.output = { ...e.result.output, content: note };
            }
            s.noted = p.key;
            await record({ kind: "read-deduped", session: e.sessionID, beforeChars: before, afterChars: note.length });
            return;
          }
          // Remember only what was really delivered: the host may cut a read short (output.next says
          // where it stopped). Unknown truncation = remember nothing, so a later read is never hidden.
          const out = e.result.output && typeof e.result.output === "object" ? e.result.output : {};
          let end = p.end;
          if (Number.isFinite(out.next) && out.next > p.start) end = Math.min(end, out.next);
          else if (out.truncated === true || e.result.metadata?.truncated === true) {
            if (!Number.isFinite(out.next)) return;
          }
          const list = s.reads.get(p.abs) || [];
          list.push({ start: p.start, end, mtimeMs: p.mtimeMs, call: s.calls, at: Date.now() });
          s.reads.set(p.abs, list.slice(-8));
          return;
        }
        if (NEVER_COMPACT.has(e.tool) || !cfg.compact || flag("no-compact")) return;
        const opts = SHELL_TOOLS.has(e.tool) ? cfg : { ...cfg, maxLines: cfg.otherMaxLines };
        const before = textOf(e.result).length;
        if (mapText(e.result, (t) => compact(t, opts))) {
          await record({ kind: "compacted", tool: e.tool, session: e.sessionID, beforeChars: before, afterChars: textOf(e.result).length });
        }
      });
    }
  };
}

export default createPlugin();
