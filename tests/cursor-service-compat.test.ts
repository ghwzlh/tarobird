import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { assertManagedServiceRuntimeCompatible } from "../src/host-cli/service-manager.js";

it("requires Cursor state capability before an old runtime can read a saved Cursor path", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-cursor-service-"));
  try {
    const directory = path.join(root, "host"), entrypoint = path.join(root, "package/dist/src/index.js"), metadata = path.join(root, "package/package.json");
    await mkdir(directory); await mkdir(path.dirname(entrypoint), { recursive: true });
    const capabilities = ["pi-state-v1", "omp-state-v1", "service-extra-environment-v1"];
    await writeFile(metadata, JSON.stringify({ tarobotHostCapabilities: capabilities }));
    const file = path.join(directory, "engine-settings.json"), settings = { format: 1, revision: "fixture", paths: { cursor: process.execPath }, receipts: [] };
    await writeFile(file, JSON.stringify(settings), { mode: 0o600 });
    const before = await readFile(file);
    await expect(assertManagedServiceRuntimeCompatible(directory, { entrypoint })).rejects.toThrow("host_service_runtime_cursor_state_incompatible");
    expect(await readFile(file)).toEqual(before);
    await writeFile(metadata, JSON.stringify({ tarobotHostCapabilities: [...capabilities, "cursor-state-v1"] }));
    await expect(assertManagedServiceRuntimeCompatible(directory, { entrypoint })).resolves.toBeUndefined();
    await writeFile(file, "unreadable settings");
    await expect(assertManagedServiceRuntimeCompatible(directory, { entrypoint })).resolves.toBeUndefined();
    await writeFile(metadata, JSON.stringify({ tarobotHostCapabilities: capabilities }));
    await expect(assertManagedServiceRuntimeCompatible(directory, { entrypoint })).rejects.toThrow("host_service_runtime_cursor_state_unverified");
    await writeFile(file, JSON.stringify({ ...settings, paths: {} }));
    await expect(assertManagedServiceRuntimeCompatible(directory, { entrypoint })).resolves.toBeUndefined();
    const physical = await realpath(directory), options = { platform: "linux" as const, home: root };
    // Read an isolated persisted receipt; no OS service is installed or started.
    await writeFile(path.join(directory, "host-service.json"), JSON.stringify({ version: 1, platform: "linux", directory: physical, home: root, executable: process.execPath, entrypoint, revisionId: "fixture",
      label: `com.tarocub.host.${createHash("sha256").update(physical).digest("hex").slice(0, 20)}`, environment: { PATH: "/usr/bin", HOME: root, CURSOR_EXECUTABLE: process.execPath }, enabled: false, installedAt: "2026-11-28T00:00:00Z" }));
    await expect(assertManagedServiceRuntimeCompatible(directory, { entrypoint }, options)).rejects.toThrow("host_service_runtime_cursor_state_incompatible");
    await writeFile(metadata, JSON.stringify({ tarobotHostCapabilities: [...capabilities, "cursor-state-v1"] }));
    await expect(assertManagedServiceRuntimeCompatible(directory, { entrypoint }, options)).resolves.toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});
