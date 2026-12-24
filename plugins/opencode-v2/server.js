// ai-coding-token-optimizer — OpenCode 2.x server plugin.
// Load it by listing this DIRECTORY in opencode.json:
//   "plugins": ["/path/to/ai-coding-token-optimizer/plugins/opencode-v2"]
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
import { LOCK_FILE, PolicyError, blockedReason, commandDir, compact, deliveredReadRange, ensureNodeModules, failOpen, outputFingerprint, psFix, readRange, readRangeCovered, settings, toolMatcher, workspaceFingerprint } from "./core.js";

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
    setup: failOpen(async (ctx = {}) => {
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
        await ctx.tool.transform(failOpen((editor) => {
          for (const t of editor.list()) if (drop(t.id) && !SHELL_TOOLS.has(t.id) && !NEVER_COMPACT.has(t.id)) editor.remove(t.id);
        }));
      }
      if (cfg.fixPowerShell && typeof ctx.shell?.hook === "function") {
        await ctx.shell.hook("create.before", failOpen(async (e) => {
          if (!/(powershell|pwsh)(\.exe)?$/i.test(String(e.shell || ""))) return;
          const fixed = psFix(e.command);
          if (fixed === e.command) return;
          e.command = fixed;
          await record({ kind: "ps-fixed" });
        }));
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

      await ctx.tool.hook("execute.before", failOpen(async (e) => {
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
            throw new PolicyError(
              `Blocked by ai-coding-token-optimizer (${why}). node_modules is ready in this folder` +
                (deps === "linked" ? " (linked from the main checkout, identical lockfile)" : "") +
                ". Do not install anything: skip this step and run your check directly (for example `npx tsc --noEmit`)."
            );
          }
          if (deps === "lock-differs" || deps === "no-source") {
            throw new PolicyError(
              `Blocked by ai-coding-token-optimizer (${why}). node_modules is missing here and cannot be borrowed (` +
                (deps === "lock-differs" ? "this branch's lockfile differs from main" : "no main checkout with node_modules") +
                "). Do not retry installs or npx: finish the code change, skip local typecheck/tests, and say in your report that dependencies must be installed by the owner (CI will still check the PR)."
            );
          }
          throw new PolicyError(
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
            throw new PolicyError(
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
            if (st.size > 4 * 1024 * 1024) return; // No safe identity without hashing: do not dedupe.
            const hash = createHash("sha1").update(await readFile(abs)).digest("hex");
            mtimeMs = `${st.mtimeMs}:${st.size}:${hash}`;
          } catch {
            return;
          }
          const { start, end } = readRange(args);
          const key = `${abs}|${start}|${end}`;
          const earlier = readRangeCovered(s.reads.get(abs) || [], { start, end, mtimeMs }, {
            calls: s.calls, now: Date.now(), withinCalls: cfg.dedupeWithinCalls, withinMs: cfg.dedupeWithinMs
          });
          const asked = s.noted === key;
          s.noted = null;
          pending.set(e.id, { abs, start, end, mtimeMs, key, state: s, duplicate: earlier && !asked });
        }
      }));

      await ctx.tool.hook("execute.after", failOpen(async (e) => {
        if (e.status !== "completed" || !e.result) {
          pending.delete(e.id);
          return;
        }
        if (READ_TOOLS.has(e.tool)) {
          const p = pending.get(e.id);
          pending.delete(e.id);
          if (!p) return;
          // Includes before-hooks whose asynchronous fingerprinting crossed a reset.
          const s = p.state;
          if (sessions.get(e.sessionID || "default") !== s) return;
          const text = textOf(e.result);
          const before = text.length;
          // A bounded page may be complete for this request; partial/unknown pages cannot be notes.
          const { end } = deliveredReadRange(text, p, e.result.output, e.result.metadata);
          if (end === null) return;
          if (p.duplicate && before > cfg.minDedupeChars && end === p.end) {
            const note =
              `[ai-coding-token-optimizer] This range of the file is unchanged since you read it a few steps ago; that text is already in your context, so it was not sent again. ` +
              "If you no longer have it (for example after a summary), read the same range again and the full text will be returned.";
            e.result.content = [{ type: "text", text: note }];
            if (e.result.output && typeof e.result.output === "object") {
              // Both the structured and the visible text must show the note (some hosts render `output.output`).
              const next = { ...e.result.output };
              if (typeof next.content === "string") next.content = note;
              if (typeof next.output === "string") next.output = note;
              e.result.output = next;
            }
            s.noted = p.key;
            await record({ kind: "read-deduped", session: e.sessionID, beforeChars: before, afterChars: note.length });
            return;
          }
          // Only a continuation backed by delivered lines can claim a paged range.
          const list = s.reads.get(p.abs) || [];
          list.push({ start: p.start, end, mtimeMs: p.mtimeMs, call: s.calls, at: Date.now() });
          s.reads.set(p.abs, list.slice(-8));
          return;
        }
        // Same failing command, same output, nothing changed in the working tree since: point back to
        // the earlier output instead of sending it again. Running it once more returns the full text.
        if (cfg.dedupeRepeatedFailures && SHELL_TOOLS.has(e.tool) && typeof e.input?.command === "string") {
          const out = e.result.output && typeof e.result.output === "object" ? e.result.output : {};
          const exit = out.exitCode ?? e.result.metadata?.exit;
          const text = textOf(e.result);
          const s = state(e.sessionID);
          const key = `${commandDir(e.input.command, e.input.workdir || root)}|${e.input.command.trim()}`;
          s.failures ??= new Map();
          if (typeof exit === "number" && exit !== 0 && text.length > 400) {
            const ws = workspaceFingerprint(commandDir(e.input.command, e.input.workdir || root));
            const fp = outputFingerprint(text);
            const prev = s.failures.get(key);
            const same = ws && prev && prev.ws === ws && prev.fp === fp && prev.exit === exit && Date.now() - prev.at < cfg.dedupeWithinMs;
            if (same && !prev.noted) {
              prev.noted = true;
              const note =
                `[ai-coding-token-optimizer] Same failure as shell call #${prev.call} (same command, exit code ${exit}, same output) and no file changed since, so the output was not sent again: it is above. ` +
                "Fix the cause first. If you no longer have that output (for example after a summary), run the same command again and the full output will be returned.";
              mapText(e.result, () => note);
              await record({ kind: "failure-deduped", session: e.sessionID, beforeChars: text.length, afterChars: note.length });
              return;
            }
            s.failures.set(key, { ws, fp, exit, call: s.calls, at: Date.now(), noted: false });
          } else {
            s.failures.delete(key);
          }
        }
        if (NEVER_COMPACT.has(e.tool) || !cfg.compact || flag("no-compact")) return;
        const opts = SHELL_TOOLS.has(e.tool) ? { ...cfg, command: e.input?.command } : { ...cfg, maxLines: cfg.otherMaxLines };
        const before = textOf(e.result).length;
        if (mapText(e.result, (t) => compact(t, opts))) {
          await record({ kind: "compacted", tool: e.tool, session: e.sessionID, beforeChars: before, afterChars: textOf(e.result).length });
        }
      }));
    })
  };
}

export default createPlugin();
