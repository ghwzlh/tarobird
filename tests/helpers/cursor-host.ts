import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HubServer } from "../../src/hub/server.js";

/** Shared by CLI and browser regressions. Actual Hub, worker, Bridge and ACP. */
export async function cursorHost(root: string, clientDir?: string, features = false) {
  const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
  const bin = path.join(root, "bin"); await mkdir(bin);
  await copyFile(path.join(fixtures, "cursor-acp.mjs"), path.join(bin, "cursor-acp.mjs"));
  const command = path.join(bin, process.platform === "win32" ? "agent.cmd" : "agent");
  // Exact npm-style JS launcher: spawnEngine runs the peer with the Host Node.
  await writeFile(command, process.platform === "win32"
    ? '@echo off\r\n"%~dp0\\node.exe" "%~dp0\\cursor-acp.mjs" %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + path.join(bin, "cursor-acp.mjs") + '" "$@"\n');
  await chmod(command, 0o700);
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), ...(clientDir ? { clientDir } : {}), managedBots: {
    entrypoint: path.join(fixtures, "cursor-gateway.mjs"), env: { ...process.env, CURSOR_EXECUTABLE: command, TAROBOT_MODEL_DISCOVERY: "1", CURSOR_FIXTURE_FEATURES: features ? "1" : "0",
      CODEX_EXECUTABLE: path.join(bin, "missing-codex"), CLAUDE_EXECUTABLE: path.join(bin, "missing-claude"), KIMI_EXECUTABLE: path.join(bin, "missing-kimi"), DSH_EXECUTABLE: path.join(bin, "missing-dsh"), ANTIGRAVITY_EXECUTABLE: path.join(bin, "missing-agy"), PI_EXECUTABLE: path.join(bin, "missing-pi"), OMP_EXECUTABLE: path.join(bin, "missing-omp") },
  } });
  const profile = await hub.profile.read();
  await hub.profile.update({ revision: profile.revision, name: "Cursor test host" });
  return hub;
}
