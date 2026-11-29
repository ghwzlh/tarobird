import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CursorAcpAdapter } from "../src/codex/cursor-acp-adapter.js";
import { CursorAcpClient, type CursorSpawn } from "../src/codex/cursor-acp-client.js";
import type { CodexUserMessageInput, EngineStreamEvent } from "../src/codex/adapter.js";
import { parseCursorModels } from "../src/runtime/cursor-model-discovery.js";
import { resolveCursorExecutable, resolveCursorLaunchCommand } from "../src/runtime/cursor-executable.js";

const fixture = path.resolve("tests/fixtures/cursor-acp.mjs");
let root: string;
const adapters: CursorAcpAdapter[] = [];
const children: ReturnType<typeof spawn>[] = [];
const nativeSpawn: CursorSpawn = (_command, args, options) => { const child = spawn(process.execPath, [fixture, ...args], options); children.push(child); return child; };
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "tarobird-cursor-")); });
afterEach(async () => { await Promise.all(adapters.splice(0).map(a => a.destroy())); expect(children.splice(0).every(c => c.exitCode !== null || c.signalCode !== null)).toBe(true); await rm(root, { recursive: true, force: true }); });
function adapter(extra: Partial<ConstructorParameters<typeof CursorAcpAdapter>[0]> = {}) {
  const value = new CursorAcpAdapter({ command: "fixture", workspacePath: root, spawn: nativeSpawn, cancelTimeoutMs: 50, requestTimeoutMs: 2_000, ...extra }); adapters.push(value); return value;
}
const input = (text: string, extra: Partial<CodexUserMessageInput> = {}): CodexUserMessageInput => ({ text, files: [], ...extra });
const requests = async () => (await readFile(path.join(root, "requests.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));

it("uses each Agent Bus project override for native process cwd and new ACP sessions", async () => {
  const a = adapter(), sessions: string[] = [];
  for (const name of ["项目 A", "project B"]) {
    const project = path.join(root, name); await mkdir(project);
    const result = await a.sendUserMessage("tarobot-bus-" + (await import("node:crypto")).randomUUID(), input("project task", { workspaceOverride: project }));
    sessions.push(result.sessionId!);
    const records = (await readFile(path.join(project, "requests.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(records.find(record => record.method === "session/new").params.cwd).toBe(await realpath(project));
    expect(records.some(record => record.method === "session/load")).toBe(false);
  }
  expect(new Set(sessions).size).toBe(2);
  await expect(readFile(path.join(root, "requests.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("authenticates, streams text/tools, and restores durable sessions after adapter restart without replaying history", async () => {
  const a = adapter(), initial = await a.createSession(), events: EngineStreamEvent[] = [];
  const result = await a.sendUserMessage(initial.sessionId, input("first", { onEngineEvent: event => { events.push(event); } }));
  expect(result.text).toBe("Hello 世界 · native-default"); expect(result.sessionId).not.toBe(initial.sessionId);
  expect(events.map(event => event.type)).toEqual(["session", "thinking", "tool_use", "tool_result", "assistant_text", "assistant_text", "result"]);
  await a.destroy();
  expect(JSON.parse((await adapter().sendUserMessage(result.sessionId!, input("history"))).text)).toEqual(["first", "history"]);
  expect((await requests()).filter(r => r.method === "session/prompt")).toHaveLength(2);
  expect((await requests()).filter(r => r.method === "authenticate")).toHaveLength(2);
});

it("reapplies changed and cleared model defaults and private instructions on the same session", async () => {
  const configPath = path.join(root, "config.json"); await writeFile(configPath, JSON.stringify({ engine: "cursor", model: "model-a" }));
  const a = adapter({ configPath }); const session = await a.createSession();
  const first = await a.sendUserMessage(session.sessionId, input("first", { instructions: "Private delivery rule" }));
  expect(first.text).toContain("model-a");
  await writeFile(configPath, JSON.stringify({ engine: "cursor", model: "model-b" }));
  expect((await a.sendUserMessage(first.sessionId!, input("second"))).text).toContain("model-b");
  await writeFile(configPath, JSON.stringify({ engine: "cursor" }));
  expect((await a.sendUserMessage(first.sessionId!, input("third"))).text).toContain("native-default");
  expect((await requests()).find(r => r.method === "session/prompt").params.prompt[0].text).toContain("Private delivery rule");
});

it("reserves the native session while its binding event is still being persisted", async () => {
  const a = adapter(), session = await a.createSession();
  const result = await a.sendUserMessage(session.sessionId, input("first", { onEngineEvent: async event => {
    if (event.type !== "session") return;
    await expect(a.sendUserMessage(event.sessionId!, input("duplicate"))).rejects.toThrow("busy");
    await expect(a.sendUserMessage(session.sessionId, input("duplicate"))).rejects.toThrow("busy");
  } }));
  expect(result.text).toContain("Hello");
  expect((await requests()).filter(r => r.method === "session/prompt")).toHaveLength(1);
});

it.each(["once", "deny"])("maps native permission choices without promising process-wide approval persistence: %s", async choice => {
  const a = adapter(), session = await a.createSession();
  const result = await a.sendUserMessage(session.sessionId, input("permission", { onApprovalRequest: async request => {
    expect(request.engine).toBe("cursor"); expect(request.approvalScopes).toEqual({ once: "once" });
    return choice === "deny" ? { behavior: "deny" } : { behavior: "allow", scope: choice as "once" | "session" };
  } }));
  expect(JSON.parse(result.text).outcome.optionId).toBe(choice === "once" ? "yes" : "no");
});

it("accepts the shared SessionManager logical handle and validates native resume without prompting", async () => {
  const a = adapter();
  const first = await a.sendUserMessage("tarobot-demo-12345", input("first"));
  expect(await a.listExternalSessions()).toEqual([{ sessionId: first.sessionId, cwd: await import("node:fs/promises").then(fs => fs.realpath(root)), title: "Demo session", updatedAt: "2026-11-28T00:00:00Z" }]);
  expect((await a.validateExternalSession(first.sessionId!)).sessionId).toBe(first.sessionId);
  await expect(a.validateExternalSession("missing")).rejects.toThrow("not found");
  expect((await requests()).filter(r => r.method === "session/prompt")).toHaveLength(1);
});

it("stops during initialization and leaves no native worker behind", async () => {
  const a = adapter({ childEnv: { ...process.env, CURSOR_FIXTURE_SLOW_INIT: "1" } });
  const controller = new AbortController();
  const task = a.sendUserMessage("tarobot-demo-pending", input("hello", { abortSignal: controller.signal }));
  const assertion = expect(task).rejects.toMatchObject({ name: "AbortError" });
  try {
    await vi.waitFor(async () => expect((await requests()).some(r => r.method === "initialize")).toBe(true), { timeout: 10_000 });
  } finally { controller.abort(); await assertion; }
  expect(a.hasPendingNativeWork()).toBe(false);
});

it("keeps questions/plans interactive in bypass and handles comma-containing multi-select labels", async () => {
  const configPath = path.join(root, "config.json"); await writeFile(configPath, JSON.stringify({ engine: "cursor", approvalMode: "bypass" }));
  const a = adapter({ configPath }), session = await a.createSession(), approve = vi.fn(async () => ({ behavior: "allow" as const, updatedInput: { answers: { Choose: "Alpha, one, Beta" } } }));
  const permission = await a.sendUserMessage(session.sessionId, input("permission", { onApprovalRequest: approve })); expect(approve).not.toHaveBeenCalled();
  expect(JSON.parse((await a.sendUserMessage(permission.sessionId!, input("question", { onApprovalRequest: approve }))).text)).toMatchObject({ outcome: { outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["a", "b"] }] } });
  expect(JSON.parse((await a.sendUserMessage(permission.sessionId!, input("plan", { onApprovalRequest: approve }))).text).outcome.outcome).toBe("accepted");
  expect(approve).toHaveBeenCalledTimes(2);
});

it.each(["wait", "ignore-cancel", "permission"])("settles stop and approval waits before allowing another task: %s", async text => {
  const a = adapter(), session = await a.createSession(), controller = new AbortController();
  let nativeId = "", started!: () => void; const ready = new Promise<void>(r => { started = r; });
  const task = a.sendUserMessage(session.sessionId, input(text, { abortSignal: controller.signal, onEngineEvent: event => { if (event.type === "session") nativeId = event.sessionId!; }, onProgress: started, onApprovalRequest: () => { started(); return new Promise(() => {}); } }));
  const assertion = expect(task).rejects.toMatchObject({ name: "AbortError" });
  await ready; controller.abort(); await assertion; expect(a.hasPendingNativeWork()).toBe(false);
  expect((await a.sendUserMessage(nativeId, input("next"))).text).toContain("Hello");
});

it.each(["malformed", "exit", "timeout"])("fails uncertain tasks without automatic replay: %s", async text => {
  const a = adapter({ requestTimeoutMs: 150 }), session = await a.createSession();
  await expect(a.sendUserMessage(session.sessionId, input(text))).rejects.toThrow();
  expect((await requests()).filter(r => r.method === "session/prompt")).toHaveLength(1);
  expect(a.hasPendingNativeWork()).toBe(false);
});

it("refuses logged-out hosts before ACP authenticate could open a browser", async () => {
  const a = adapter({ childEnv: { ...process.env, CURSOR_FIXTURE_LOGIN: "0" } }), session = await a.createSession();
  await expect(a.sendUserMessage(session.sessionId, input("hello"))).rejects.toThrow("agent login");
  await expect(readFile(path.join(root, "requests.jsonl"))).rejects.toThrow();
});

it("supports a restored not-yet-started handle and independently isolated conversations", async () => {
  const first = await adapter().createSession(), second = await adapter().createSession();
  const [a, b] = await Promise.all([adapter().sendUserMessage(first.sessionId, input("one")), adapter().sendUserMessage(second.sessionId, input("two"))]);
  expect(a.sessionId).not.toBe(b.sessionId);
  expect(JSON.parse((await adapter().sendUserMessage(a.sessionId!, input("history"))).text)).toEqual(["one", "history"]);
});

it("rejects requests after close without leaving timers pending", async () => {
  const client = new CursorAcpClient("fixture", process.env, root, nativeSpawn); await client.close();
  await expect(client.request("initialize", {})).rejects.toThrow();
});

it("parses native model labels and returns only the engine default on unavailable output", () => {
  expect(parseCursorModels("Available models\nmodel-a - Model A (default)\nmodel-b - Model B\nmodel-a - Duplicate").choices).toEqual([{ id: "", efforts: [""] }, { id: "model-a", label: "Model A", efforts: [""] }, { id: "model-b", label: "Model B", efforts: [""] }]);
  expect(parseCursorModels("Failed to load models")).toMatchObject({ status: "unavailable", answered: false, choices: [{ id: "" }] });
});

it("uses explicit Cursor paths and refuses relative launch or workspace PATH shadows", () => {
  expect(resolveCursorExecutable({ cursor_executable: '"C:/engines/Cursor Agent/agent.ps1"' }, "win32")).toBe("C:/engines/Cursor Agent/agent.ps1");
  expect(resolveCursorLaunchCommand("agent", { PATH: ".;relative", PATHEXT: ".CMD;.EXE" }, "win32")).toBeUndefined();
  expect(resolveCursorLaunchCommand("./agent", {}, "linux")).toBeUndefined();
  expect(resolveCursorLaunchCommand(process.execPath, process.env)).toBe(process.execPath);
});
