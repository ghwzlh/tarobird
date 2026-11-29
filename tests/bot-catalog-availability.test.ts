import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BotManager } from "../src/hub/bot-manager.js";
import { HubEngineSettings } from "../src/hub/engine-settings.js";
import { HubServer } from "../src/hub/server.js";
import { engineSettingsFile } from "../src/runtime/host-engine-settings.js";
import { enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-picker-"));
  const hub = await HubServer.start({ stateDir: root });
  const env = { HOME: root, USERPROFILE: root, PATH: root, CODEX_EXECUTABLE: process.execPath, CURSOR_EXECUTABLE: process.execPath };
  const settings = new HubEngineSettings(root, () => env);
  const manager = new BotManager(hub.store, root, { entrypoint: "unused", env, engineSettings: settings }, () => hub.instanceUrl, async () => {});
  cleanup.push(async () => { await manager.close(); await settings.close(); await hub.close(); await rm(root, { recursive: true, force: true }); });
  return { manager, settings, root };
}

it("returns detected executables before slow environment and model probes, and joins background detection", async () => {
  const { manager, settings } = await fixture();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const warm = vi.spyOn(settings, "warmDiscovery").mockImplementation(async () => { await pending; return {}; });
  const read = vi.spyOn(manager, "engineCatalog").mockImplementation(async id => {
    await new Promise(resolve => setTimeout(resolve, 350));
    return { id, available: true, models: [{ id: "fixture", efforts: [""] }], defaultModel: "fixture", defaultEffort: "", readAt: 1 };
  });
  // A bounded race makes the old blocking path fail without leaving a hung test.
  const started = performance.now();
  const response = manager.catalog(undefined, undefined, { availabilityOnly: true });
  let responseMs = 0; void response.then(() => { responseMs = performance.now() - started; });
  const value = await Promise.race([response, new Promise<undefined>(resolve => setTimeout(resolve, 500))]);
  finish();
  await response;
  expect(value, "CLI choices must not wait for shell or model probes").toBeDefined();
  expect(value?.discoveryPending).toBe(true);
  expect(value?.engines.find(engine => engine.id === "codex")).toMatchObject({ available: true, modelsPending: true });
  expect(value?.engines.find(engine => engine.id === "cursor")).toMatchObject({ available: true, modelsPending: true });
  expect(read).not.toHaveBeenCalled();
  await manager.catalog(undefined, undefined, { availabilityOnly: true });
  expect(warm).toHaveBeenCalledTimes(1);
  console.log(`Executable-only catalog: ${Math.round(responseMs)} ms`);
});

it("reads models only for the selected engine and leaves the complete CLI catalog unchanged", async () => {
  const { manager, settings } = await fixture();
  vi.spyOn(settings, "warmDiscovery").mockResolvedValue({});
  const read = vi.spyOn(manager, "engineCatalog").mockImplementation(async id => ({ id, available: true, models: [{ id: id + "-model", efforts: [""] }], defaultModel: "", defaultEffort: "", readAt: 1 }));
  const selected = await manager.catalog(undefined, undefined, { engine: "cursor" });
  expect(selected.engines.map(item => item.id)).toEqual(["cursor"]);
  expect(read.mock.calls.map(call => call[0])).toEqual(["cursor"]);
  read.mockClear();
  const full = await manager.catalog();
  expect(full.engines).toHaveLength(8);
  expect(read).toHaveBeenCalledTimes(8);
});

it("availability honors manual paths and fails closed when settings are damaged", async () => {
  const { manager, settings, root } = await fixture();
  vi.spyOn(settings, "warmDiscovery").mockResolvedValue({});
  await settings.update({ engine: "claude", path: process.execPath, requestId: "manual", revision: "default" }, apply => apply());
  expect((await manager.catalog(undefined, undefined, { availabilityOnly: true })).engines.find(item => item.id === "claude")?.available).toBe(true);
  await writeFile(engineSettingsFile(root), "{broken");
  await expect(manager.catalog(undefined, undefined, { availabilityOnly: true })).rejects.toThrow("engine_settings_unavailable");
});

it("the owner API exposes fast and selected catalogs while retaining legacy filters and authorization", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-picker-api-"));
  const hub = await HubServer.start({ stateDir: root, managedBots: { entrypoint: "unused", env: { HOME: root, USERPROFILE: root, PATH: root, CURSOR_EXECUTABLE: process.execPath } } });
  cleanup.push(async () => { await hub.close(); await rm(root, { recursive: true, force: true }); });
  vi.spyOn(hub.engineSettings, "warmDiscovery").mockResolvedValue({});
  const read = vi.spyOn(BotManager.prototype, "engineCatalog").mockImplementation(async id => ({ id, available: true, models: [{ id: "fixture", efforts: [""] }], defaultModel: "fixture", defaultEffort: "", readAt: 1 }));
  const device = testDevice("catalog-owner"); await enrollTrusted(hub.auth, device);
  const { token } = await loginFor(hub.auth, device);
  const request = (query: string, authorized = true) => fetch(`${hub.url}/api/bots/catalog?${query}`, { headers: authorized ? { authorization: `Bearer ${token}` } : {} });
  const fast = await request("availabilityOnly=1&includeCursor=1");
  expect(fast.status).toBe(200);
  expect((await fast.json()).engines.find((item: { id: string }) => item.id === "cursor")).toMatchObject({ available: true, modelsPending: true });
  expect(read).not.toHaveBeenCalled();
  const selected = await request("engine=cursor&includeCursor=1");
  expect((await selected.json()).engines.map((item: { id: string }) => item.id)).toEqual(["cursor"]);
  expect(read).toHaveBeenCalledTimes(1);
  const legacy = await request("availabilityOnly=1");
  expect((await legacy.json()).engines.map((item: { id: string }) => item.id)).toEqual(["codex", "claude", "kimi", "deepseek", "antigravity"]);
  expect((await request("engine=invalid")).status).toBe(400);
  expect((await request("availabilityOnly=1", false)).status).toBe(401);
  await hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
  expect((await request("availabilityOnly=1")).status).toBe(403);
  expect((await request("engine=cursor&includeCursor=1")).status).toBe(403);
});
