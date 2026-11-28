import path from "node:path";
import { executableCandidates, resolveEngineExecutable } from "./engine-process.js";

/** Resolve bare commands before entering a Bot workspace (Windows searches cwd). */
export function resolveCursorLaunchCommand(command: string, env: NodeJS.ProcessEnv, platform = process.platform): string | undefined {
  const windows = platform === "win32", p = windows ? path.win32 : path.posix;
  const name = command.trim().replace(/^"(.*)"$/, "$1");
  if (!name || /[\x00-\x1f\x7f]/.test(name)) return undefined;
  if (windows ? /[\\/]/.test(name) : name.includes("/")) return p.isAbsolute(name) ? name : undefined;
  return executableCandidates(name, env, platform).filter(file => p.isAbsolute(file))
    .map(file => resolveEngineExecutable(file, env, platform)).find(Boolean);
}

/** Cursor Agent, not the Cursor editor executable. Explicit owner paths win. */
export function resolveCursorExecutable(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const windows = platform === "win32", p = windows ? path.win32 : path.posix;
  const value = (key: string) => env[key] ?? (windows ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1] : undefined);
  if (value("CURSOR_EXECUTABLE")?.trim()) return value("CURSOR_EXECUTABLE")!.trim().replace(/^"(.*)"$/, "$1");
  for (const name of ["agent", "cursor-agent"]) {
    const executable = resolveCursorLaunchCommand(name, env, platform);
    if (executable && p.isAbsolute(executable)) return executable;
  }
  const home = value(windows ? "USERPROFILE" : "HOME");
  const local = value("LOCALAPPDATA") || (home && p.join(home, "AppData", "Local"));
  const candidates = windows
    ? local ? [p.join(local, "cursor-agent", "agent.ps1")] : []
    : home ? [p.join(home, ".local", "bin", "agent"), p.join(home, ".local", "bin", "cursor-agent")] : [];
  return candidates.find(file => p.isAbsolute(file) && resolveEngineExecutable(file, env, platform)) ?? "agent";
}
