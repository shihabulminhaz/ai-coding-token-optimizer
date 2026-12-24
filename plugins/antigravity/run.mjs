#!/usr/bin/env node
// ai-coding-token-optimizer — runs one agy shell command (base64) in Windows PowerShell (bash off Windows), the shell
// agy uses, and prints its output compacted. Exit code is passed through.
// A failing command that fails again with the same output while no file changed is answered with
// a short note instead of the same output (running it once more returns the full output).
//   node run.mjs <conversation-key> <base64 command>
import { spawn } from "node:child_process";
import { compact, outputFingerprint, settings, workspaceFingerprint } from "../opencode-v2/core.js";
import { envOptions, loadState, record, saveState } from "./hooks.mjs";

const [conv, b64] = process.argv.slice(2);
const command = Buffer.from(b64 || "", "base64").toString("utf8");
const o = settings(envOptions());
const cwd = process.cwd();

// PowerShell -Command reports only 1 for a failed native program; pass its real exit code through
// (a failing cmdlet as the last statement still exits 1).
// Windows PowerShell writes the OEM code page to a pipe by default, which turns other scripts into "?".
const utf8 = "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}";
const script = `${utf8}\n${command}\n$__ok = $?; if ($LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $__ok) { exit 1 }`;
// Off Windows agy runs commands in bash, so this does too (bash passes the real exit code itself).
const child = process.platform === "win32"
  ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  : spawn("bash", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
let raw = "";
// Decode as a stream: a multi-byte character split over two chunks must not turn into "\uFFFD".
child.stdout.setEncoding("utf8").on("data", (d) => (raw += d));
child.stderr.setEncoding("utf8").on("data", (d) => (raw += d));
child.on("error", (e) => (raw += `${e.message}\n`)); // shell not found: "close" still follows
child.on("close", (code) => {
  const exit = code ?? 1;
  let text = raw;
  if (o.dedupeRepeatedFailures) {
    const s = loadState(conv);
    s.failures ??= {};
    s.calls = (s.calls || 0) + 1;
    const key = `${cwd}|${command.trim()}`;
    if (exit !== 0 && raw.length > 400) {
      const ws = workspaceFingerprint(cwd);
      const fp = outputFingerprint(raw);
      const prev = s.failures[key];
      if (ws && prev && prev.ws === ws && prev.fp === fp && prev.exit === exit && Date.now() - prev.at < o.dedupeWithinMs && !prev.noted) {
        prev.noted = true;
        saveState(conv, s);
        const note = `[ai-coding-token-optimizer] Same failure as before (same command, exit code ${exit}, same output) and no file changed since, so the output was not sent again: it is above. ` +
          "Fix the cause first. If you no longer have that output (for example after a summary), run the same command again and the full output will be returned.";
        record({ kind: "failure-deduped", beforeChars: raw.length, afterChars: note.length });
        process.stdout.write(note);
        process.exitCode = exit;
        return;
      }
      s.failures[key] = { ws, fp, exit, at: Date.now(), noted: false };
    } else {
      delete s.failures[key];
    }
    saveState(conv, s);
  }
  if (o.compact) text = compact(raw, exit === 0 ? { ...o, command } : o);
  if (text.length !== raw.length) record({ kind: "compacted", tool: "run_command", beforeChars: raw.length, afterChars: text.length });
  process.stdout.write(text);
  process.exitCode = exit; // not process.exit(): that can cut off output still being written to a pipe
});
