import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentBusResolvedWorkspace } from "../client-protocol/agent-bus.js";

/** Resolve on the executing Host. Never create or silently replace a project. */
export async function resolveAgentBusWorkspace(raw: string, hostId: string): Promise<AgentBusResolvedWorkspace> {
  if (!raw || !path.isAbsolute(raw) || raw.includes(String.fromCharCode(0))) throw new Error("agent_bus_workspace_unavailable");
  try {
    const physical = await realpath(raw);
    if (!(await stat(physical)).isDirectory()) throw new Error("not_directory");
    const identity = process.platform === "win32" ? physical.toLowerCase() : physical;
    return { path: physical, projectId: createHash("sha256").update(JSON.stringify([hostId, identity])).digest("hex") };
  } catch { throw new Error("agent_bus_workspace_unavailable"); }
}

export async function requireAgentBusWorkspace(workspace: AgentBusResolvedWorkspace): Promise<string> {
  const current = await resolveAgentBusWorkspace(workspace.path, "validation");
  if (current.path !== workspace.path) throw new Error("agent_bus_workspace_changed");
  return workspace.path;
}
