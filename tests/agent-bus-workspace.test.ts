import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { requireAgentBusWorkspace, resolveAgentBusWorkspace } from "../src/runtime/agent-bus-workspace.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "agent-bus-workspace-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("resolves Unicode/spaces to physical host-specific identities and never creates missing projects", async () => {
  const project = path.join(root, "项目 A"); await mkdir(project);
  const workspace = await resolveAgentBusWorkspace(project, "host-one");
  expect(workspace.path).toBe(await realpath(project));
  expect(await requireAgentBusWorkspace(workspace)).toBe(workspace.path);
  expect((await resolveAgentBusWorkspace(project, "host-two")).projectId).not.toBe(workspace.projectId);
  const file = path.join(root, "plain-file"); await writeFile(file, "text");
  for (const target of ["relative", file, path.join(root, "absent"), root + "\0"]) await expect(resolveAgentBusWorkspace(target, "host-one")).rejects.toThrow("agent_bus_workspace_unavailable");
  await rm(project, { recursive: true });
  await expect(requireAgentBusWorkspace(workspace)).rejects.toThrow("agent_bus_workspace_unavailable");
});

it("freezes the physical target instead of following a later retargeted alias", async () => {
  const a = path.join(root, "a"), b = path.join(root, "b"), alias = path.join(root, "alias");
  await mkdir(a); await mkdir(b); await symlink(a, alias, process.platform === "win32" ? "junction" : "dir");
  const workspace = await resolveAgentBusWorkspace(alias, "host");
  await rm(alias); await symlink(b, alias, process.platform === "win32" ? "junction" : "dir");
  expect(await requireAgentBusWorkspace(workspace)).toBe(await realpath(a));
  await rm(a, { recursive: true }); await symlink(b, a, process.platform === "win32" ? "junction" : "dir");
  await expect(requireAgentBusWorkspace(workspace)).rejects.toThrow("agent_bus_workspace_changed");
});
