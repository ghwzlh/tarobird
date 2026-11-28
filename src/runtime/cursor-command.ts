import { StringDecoder } from "node:string_decoder";
import { spawnEngine } from "./engine-process.js";
import { killProcessTree } from "../codex/process-tree.js";
import { resolveCursorLaunchCommand } from "./cursor-executable.js";

/** Bounded native metadata commands. Output is private and must not be logged. */
export async function cursorCommand(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string, signal?: AbortSignal, spawn = spawnEngine): Promise<string> {
  if (signal?.aborted) throw new DOMException("Cursor task stopped", "AbortError");
  if (spawn === spawnEngine) {
    const resolved = resolveCursorLaunchCommand(command, env);
    if (!resolved) throw new Error("Cursor Agent not found. Install Cursor CLI or configure an absolute CURSOR_EXECUTABLE path.");
    command = resolved;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, ...(cwd ? { cwd } : {}), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const decoder = new StringDecoder("utf8");
    let output = "", size = 0, failure: Error | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      void killProcessTree(child.pid, { graceMs: 500 });
    };
    const abort = () => stop(new DOMException("Cursor task stopped", "AbortError"));
    const timer = setTimeout(() => stop(new Error("Cursor metadata command timed out")), 10_000);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) stop(new Error("Cursor metadata output is too large"));
      else output += decoder.write(chunk);
    });
    child.stderr?.on("data", () => {});
    child.once("error", error => { failure ??= error; });
    child.once("close", code => {
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (failure || code !== 0) reject(failure ?? new Error("Cursor metadata command failed"));
      else resolve(output + decoder.end());
    });
  });
}

export async function requireCursorLogin(command: string, env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal, spawn = spawnEngine): Promise<void> {
  // ACP authenticate can open a browser when logged out. Check the native
  // credential status first, retaining only the boolean and never the account.
  const raw = await cursorCommand(command, ["status", "--format", "json"], env, cwd, signal, spawn);
  let authenticated = false;
  try { authenticated = JSON.parse(raw).isAuthenticated === true; } catch { /* fail closed */ }
  if (!authenticated) throw new Error("Cursor authentication required. Run agent login on this host, then retry.");
}
