import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
}
const openNewBot = async (page: Page) => {
  await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
  await page.getByRole("menuitem", { name: "新建 Bot", exact: true }).or(page.getByRole("button", { name: "新建 Bot", exact: true })).filter({ visible: true }).click();
};

// A-10: a failed engine catalog read explains the actual cause, and recovers
// in place; only a missing endpoint asks the owner to update the Hub.
test("new Bot catalog failures name their cause and recover without reopening", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "new-bot-catalog-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await pair(page, hub);
    // This Hub runs without a Bot manager, so "pass" serves a minimal catalog
    // and "host" forwards to its real bot_creation_unavailable reply.
    let mode: "error" | "missing" | "host" | "pass" = "error";
    const catalog = { engines: [{ id: "codex", available: true, models: [{ id: "default", efforts: [] }], defaultModel: "default", defaultEffort: "" }] };
    await page.route("**/api/bots/catalog*", route => mode === "host" ? route.continue()
      : route.fulfill(mode === "pass" ? { status: 200, json: catalog } : mode === "missing" ? { status: 404, json: { error: "not_found" } } : { status: 503, json: { error: "unavailable" } }));
    await openNewBot(page);
    const alert = page.getByRole("alert").filter({ hasText: "暂时无法读取可用引擎，请重试。" });
    await expect(alert).toBeVisible();
    // A failed read must explain the empty form without a scroll to its footer.
    await expect(alert).toBeInViewport();
    await expect(alert.getByRole("button", { name: "重新读取", exact: true })).toBeInViewport();
    await expect(page.getByText("此 Hub 暂未启用 Bot 创建，请更新 Hub 后重试。", { exact: true })).toHaveCount(0);
    mode = "pass";
    await alert.getByRole("button", { name: "重新读取", exact: true }).click();
    // Every catalog failure message is gone and the served engine is offered.
    await expect(page.getByRole("alert").filter({ hasText: /引擎|Bot 创建|连接中断/ })).toHaveCount(0);
    await expect(page.getByLabel("引擎", { exact: true })).toHaveValue("codex");
    await expect(page.getByRole("status").filter({ hasText: "正在读取可用引擎…" })).toHaveCount(0);
    // A Hub without the endpoint still gets the upgrade explanation, without a retry loop.
    await page.getByRole("button", { name: "关闭新建对话", exact: true }).click();
    mode = "missing"; await openNewBot(page);
    const missing = page.getByRole("alert").filter({ hasText: "此 Hub 暂未启用 Bot 创建，请更新 Hub 后重试。" });
    await expect(missing).toBeVisible();
    await expect(missing.getByRole("button", { name: "重新读取", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "关闭新建对话", exact: true }).click();
    mode = "host"; await openNewBot(page);
    await expect(missing).toBeVisible();
    await expect(missing.getByRole("button", { name: "重新读取", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "关闭新建对话", exact: true }).click();
    mode = "pass"; catalog.engines[0]!.available = false; await openNewBot(page);
    await expect(page.getByRole("alert").filter({ hasText: "此主机尚未检测到支持的 AI CLI。" })).toBeInViewport();
    await expect(page.getByRole("button", { name: "创建 Bot", exact: true })).toBeDisabled();
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

for (const width of [390, 1360]) test(`detected engines stay selectable during slow models and ignore late selections at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-fast-picker-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  let releaseSlow!: () => void;
  const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
  let slowStarted = false, fullReads = 0, availabilityReads = 0;
  const entry = (id: string, available = true) => ({ id, available, models: [{ id: id + "-model", efforts: [""] }], defaultModel: id + "-model", defaultEffort: "" });
  try {
    await pair(page, hub);
    await page.route("**/api/bots/catalog*", async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("availabilityOnly") === "1") {
        availabilityReads++;
        return route.fulfill({ json: { discoveryPending: availabilityReads === 1, engines: [
          { ...entry("codex"), modelsPending: true }, { ...entry("cursor"), modelsPending: true }, entry("kimi", availabilityReads > 1), entry("omp", false),
        ] } });
      }
      const engine = url.searchParams.get("engine");
      if (engine === "codex") { slowStarted = true; await slow; }
      if (!engine) { fullReads++; await slow; }
      await route.fulfill({ json: { engines: engine ? [entry(engine)] : [entry("codex"), entry("cursor"), entry("kimi", false), entry("omp", false)] } });
    });
    const started = Date.now();
    await openNewBot(page);
    const engine = page.getByLabel("引擎", { exact: true }), model = page.getByLabel("模型", { exact: true });
    await expect(engine).toBeEnabled({ timeout: 2500 });
    await expect.poll(() => slowStarted).toBe(true);
    // Choosing the already selected engine must not discard its in-flight read.
    await engine.selectOption("codex");
    await expect(engine.locator("option[value=omp]")).toHaveCount(0);
    await expect(model).toBeDisabled();
    await page.getByLabel("Bot 名称", { exact: true }).fill("Fast picker");
    await expect(page.getByRole("button", { name: "创建 Bot", exact: true })).toBeDisabled();
    const elapsed = Date.now() - started;
    await engine.selectOption("cursor");
    await expect(model).toBeEnabled(); await expect(model).toHaveValue("cursor-model");
    await expect(engine.locator("option[value=kimi]")).toHaveCount(1);
    releaseSlow();
    await expect(engine).toHaveValue("cursor"); await expect(model).toHaveValue("cursor-model");
    expect(fullReads).toBe(0);
    await page.screenshot({ path: info.outputPath(`fast-engine-picker-${width}.png`), fullPage: true });
    console.log(`Engine picker enabled during held model read (${width}px): ${elapsed} ms`);
  } finally { releaseSlow(); await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("selecting the current engine keeps its pending read and a failed model read retries in place", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-picker-retry-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, fail = false;
  const cursor = { id: "cursor", available: true, models: [{ id: "model-a", efforts: [""] }], defaultModel: "model-a", defaultEffort: "", permissions: { defaultChoice: "normal", choices: [{ id: "normal", label: "normal" }, { id: "bypass", label: "bypass" }] } };
  try {
    await pair(page, hub);
    await page.route("**/api/bots/catalog*", async route => {
      if (new URL(route.request().url()).searchParams.has("availabilityOnly")) return route.fulfill({ json: { engines: [{ ...cursor, modelsPending: true }] } });
      reads++;
      if (reads === 1) await slow;
      return route.fulfill(fail ? { status: 503, json: { error: "fixture" } } : { json: { engines: [cursor] } });
    });
    await openNewBot(page);
    const engine = page.getByLabel("引擎", { exact: true }), model = page.getByLabel("模型", { exact: true });
    await expect(engine).toHaveValue("cursor"); await expect.poll(() => reads).toBe(1);
    await engine.selectOption("cursor"); release();
    await expect(model).toBeEnabled(); await expect(model).toHaveValue("model-a");
    await expect(page.getByLabel("权限与批准", { exact: true })).toHaveValue("normal");
    fail = true; await page.getByRole("button", { name: "重新读取模型", exact: true }).click();
    const error = page.getByRole("alert").filter({ hasText: "暂时无法读取模型，请重试。" });
    await expect(error).toBeVisible(); await expect(engine).toBeEnabled();
    fail = false; await error.getByRole("button", { name: "重新读取", exact: true }).click();
    await expect(model).toBeEnabled(); await expect(model).toHaveValue("model-a");
    await expect(error).toHaveCount(0);
  } finally { release(); await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
