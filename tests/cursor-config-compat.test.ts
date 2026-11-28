import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readValidatedConfigFile } from "../src/state/instance-config.js";

it.each(["cursor", "pi", "omp"])("rejects a saved %s dispatcher before execution", async engine => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-config-compat-"));
  const config = path.join(root, "config.json");
  try {
    const bytes = JSON.stringify({ engine, approvalMode: "normal", role: "dispatcher" });
    await writeFile(config, bytes);
    await expect(readValidatedConfigFile(config, { forExecution: true })).rejects.toThrow("engine_config_unreadable");
    expect(await readFile(config, "utf8")).toBe(bytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("accepts an ordinary Cursor Bot without changing its saved permissions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-config-compat-"));
  const config = path.join(root, "config.json");
  try {
    const value = { engine: "cursor", approvalMode: "normal", model: "model-a" };
    await writeFile(config, JSON.stringify(value));
    await expect(readValidatedConfigFile(config, { forExecution: true })).resolves.toMatchObject(value);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("preserves upstream strict validation of the Antigravity legacy approval marker", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-config-compat-"));
  const config = path.join(root, "config.json");
  try {
    const value = { engine: "antigravity", approvalMode: "normal", antigravityRuntime: "acp", antigravityAcpLegacyTurnApproval: true };
    await writeFile(config, JSON.stringify(value));
    await expect(readValidatedConfigFile(config, { forExecution: true })).resolves.toMatchObject(value);
    await writeFile(config, JSON.stringify({ ...value, antigravityAcpLegacyTurnApproval: "true" }));
    await expect(readValidatedConfigFile(config, { forExecution: true })).rejects.toThrow("engine_config_unreadable");
  } finally { await rm(root, { recursive: true, force: true }); }
});
