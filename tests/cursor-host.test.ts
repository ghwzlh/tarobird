import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { cursorHost } from "./helpers/cursor-host.js";
import { HubEngineSettings } from "../src/hub/engine-settings.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { HostManagement } from "../src/host-cli/management.js";
import { startHubControl } from "../src/hub/service.js";
import { blocksText } from "../src/client-protocol/index.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { createBotSchema } from "../src/client-protocol/bots.js";
import { runChatCommand } from "../src/host-cli/chat.js";
import type { CardElement } from "../src/client-protocol/index.js";
import { runTasksCommand } from "../src/host-cli/tasks.js";
import { runQueueCommand } from "../src/host-cli/queue.js";

it("creates and configures Cursor through the enrolled CLI, then runs/resumes/approves/stops through the shared Gateway", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-cursor-host-"));
  const original = HubEngineSettings.prototype.warmDiscovery;
  const discovery = vi.spyOn(HubEngineSettings.prototype, "warmDiscovery").mockImplementation(function (this: HubEngineSettings, options) { return original.call(this, { ...options, probeShell: false, timeoutMs: 500 }); });
  const hub = await cursorHost(root, undefined, true);
  let closeControl: (() => Promise<void>) | undefined, client: LocalHostClient | undefined;
  try {
    closeControl = await startHubControl(path.join(root, "hub"), { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
    client = await LocalHostClient.connect(path.join(root, "hub"), { enroll: true });
    const management = new HostManagement(client);
    expect((await management.catalog()).engines.find(e => e.id === "cursor")).toMatchObject({ available: true, catalogStatus: "ready", permissions: { defaultChoice: "normal" } });
    expect((await client.request<{ engines: { id: string }[] }>("/api/bots/catalog")).engines.some(e => e.id === "cursor")).toBe(false);
    const spec = { requestId: "cursor-create", engine: "cursor" as const, name: "Cursor demo", model: "model-a", effort: "" as const, workspace: "" };
    expect(createBotSchema.safeParse({ ...spec, role: "dispatcher" }).success).toBe(false);
    await expect(management.createBot({ ...spec, permission: "full-auto" })).rejects.toThrow("permissions_incompatible");
    const bot = await management.createBot(spec);
    expect((await management.createBot(spec)).id).toBe(bot.id);
    await vi.waitFor(async () => expect((await hub.store.bots("owner")).find(b => b.id === bot.id)?.online).toBe(1), { timeout: 15_000 });
    const config = path.join(root, "hub", "bots", bot.id, "config.json");
    expect(JSON.parse(await readFile(config, "utf8"))).toMatchObject({ engine: "cursor", model: "model-a", approvalMode: "normal" });
    const model = await management.botModel(bot.id);
    await management.botModel(bot.id, { revision: model.revision, model: "model-b", effort: "" });
    const chat = await hub.store.createConversation("owner", [bot.id], "Cursor tasks", "direct");
    const send = (text: string, requestId = randomUUID()) => runChatCommand(client!, "send", chat.id, { text, requestId });
    const has = async (text: string) => (await hub.store.snapshot("owner", chat.id)).messages.some(m => m.authorType === "bot" && blocksText(m.blocks).includes(text));
    const firstId = randomUUID();
    expect(await send("first", firstId)).toMatchObject({ type: "message.ack", requestId: firstId });
    await send("first", firstId);
    await vi.waitFor(async () => expect(await has("Hello 世界 · model-b")).toBe(true), { timeout: 12_000 });
    await send("history"); await vi.waitFor(async () => expect(await has('["first","history"]')).toBe(true), { timeout: 12_000 });
    const workspace = JSON.parse(await readFile(config, "utf8")).workspacePath as string;
    await writeFile(path.join(workspace, "artifact.txt"), "Cursor artifact exact bytes");
    await send("native-app");
    await vi.waitFor(async () => {
      const messages = (await hub.store.snapshot("owner", chat.id)).messages;
      expect(messages.some(message => message.blocks.some(block => block.type === "file" && block.name === "artifact.txt"))).toBe(true);
    }, { timeout: 12_000 });
    const fileBlock = (await hub.store.snapshot("owner", chat.id)).messages.flatMap(message => message.blocks).find(block => block.type === "file" && block.name === "artifact.txt")!;
    if (fileBlock.type !== "file") throw new Error("Missing artifact");
    const downloaded = await hub.attachments.download({ userId: "owner" }, fileBlock.attachmentId);
    expect(await readFile(downloaded.path, "utf8")).toBe("Cursor artifact exact bytes");
    await send("usage"); await vi.waitFor(async () => expect(await has("Metered reply")).toBe(true), { timeout: 12_000 });
    await send("/usage"); await vi.waitFor(async () => expect(await has("上下文占用不等于计费 token")).toBe(true), { timeout: 12_000 });
    const nativeId = (await import("node:fs/promises").then(fs => fs.readdir(workspace))).find(file => /^[0-9a-f-]{36}\.json$/.test(file))!.slice(0, -5);
    await send("/resume"); await vi.waitFor(async () => expect(await has(nativeId)).toBe(true), { timeout: 12_000 });
    await send(`/resume session ${nativeId}`);
    await vi.waitFor(async () => expect(await has(`已绑定 Cursor session：${nativeId}`)).toBe(true), { timeout: 12_000 });
    await send("/detach");
    await vi.waitFor(async () => expect(await has("已断开恢复的 session")).toBe(true), { timeout: 12_000 });
    await send("permission"); await vi.waitFor(async () => expect(await has("Write file")).toBe(true), { timeout: 12_000 });
    await send("/approve"); await vi.waitFor(async () => expect(await has('"optionId":"yes"')).toBe(true), { timeout: 12_000 });
    await send("question");
    const find = (elements: CardElement[]): CardElement | undefined => { for (const element of elements) { if (element.actionId && (element.value as { action?: string })?.action === "form_submit") return element; const nested = find(element.children ?? []); if (nested) return nested; } };
    let question: { message: string; action: string } | undefined;
    await vi.waitFor(async () => {
      for (const message of (await hub.store.snapshot("owner", chat.id)).messages) for (const block of message.blocks) if (block.type === "card") { const action = find(block.elements); if (action && !action.disabled) question = { message: message.id, action: action.actionId! }; }
      expect(question).toBeDefined();
    }, { timeout: 12_000 });
    const answers = path.join(root, "answers.json"); await writeFile(answers, JSON.stringify({ q0: ["0", "1"] }));
    expect(await runChatCommand(client!, "answer", chat.id, { ...question!, from: answers, requestId: randomUUID() })).toMatchObject({ type: "interaction.ack" });
    await vi.waitFor(async () => expect(await has('"selectedOptionIds":["a","b"]')).toBe(true), { timeout: 12_000 });
    await send("plan"); await vi.waitFor(async () => expect(await has("Cursor plan approval")).toBe(true), { timeout: 12_000 });
    await send("/deny"); await vi.waitFor(async () => expect(await has('"outcome":"rejected"')).toBe(true), { timeout: 12_000 });
    await send("children");
    await vi.waitFor(async () => expect((await runTasksCommand(client!, "list", chat.id, { bot: bot.id })).tasks).toHaveLength(2), { timeout: 12_000 });
    const tasks = await runTasksCommand(client!, "list", chat.id, { bot: bot.id });
    const alpha = tasks.tasks.find(task => task.label === "Alpha")!, beta = tasks.tasks.find(task => task.label === "Beta")!;
    expect(beta.canStop).toBe(false);
    expect(await runTasksCommand(client!, "stop", chat.id, { bot: bot.id, task: alpha.id })).toMatchObject({ outcome: "accepted" });
    expect((await runTasksCommand(client!, "list", chat.id, { bot: bot.id })).tasks.find(task => task.id === beta.id)?.status).toBe("running");
    await send("/stop");
    await send("ignore-cancel"); await vi.waitFor(async () => expect(await has("Started")).toBe(true), { timeout: 12_000 });
    await send("queued-once");
    await vi.waitFor(async () => expect((await runQueueCommand(client!, "list", chat.id, { bot: bot.id })).items.some(item => blocksText(item.message.blocks) === "queued-once")).toBe(true), { timeout: 12_000 });
    const beforeStop = (await readFile(path.join(workspace, "requests.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(beforeStop.filter(frame => frame.method === "session/prompt" && frame.params.prompt.at(-1).text === "queued-once")).toHaveLength(0);
    await send("/stop");
    expect(bot.engine).toBe("cursor");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try { await runHostCli(["--help"]); expect(JSON.stringify(log.mock.calls)).toContain("cursor"); } finally { log.mockRestore(); }
    await vi.waitFor(async () => {
      const frames = (await readFile(path.join(workspace, "requests.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
      expect(frames.filter(frame => frame.method === "session/prompt" && frame.params.prompt.at(-1).text === "queued-once")).toHaveLength(1);
    }, { timeout: 12_000 });
    await send("after-stop");
    // Inspect durable native history to prove the next turn actually completed.
    await send("history");
    await vi.waitFor(async () => expect(await has('"after-stop","history"]')).toBe(true), { timeout: 12_000 });
  } finally { client?.close(); await closeControl?.(); await hub.close(); discovery.mockRestore(); await rm(root, { recursive: true, force: true }); }
}, 60_000);
