import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CursorAcpAdapter } from "../src/codex/cursor-acp-adapter.js";
import { CursorAppTools } from "../src/codex/cursor-app-tools.js";
import { CursorUsage } from "../src/codex/cursor-usage.js";
import { CursorTasks } from "../src/codex/cursor-tasks.js";
import { failedTurnUsage, type AppPlatformTools, type EngineStreamEvent } from "../src/codex/adapter.js";
import { engineTaskSnapshotSchema } from "../src/client-protocol/engine-tasks.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const tools = (): AppPlatformTools => ({
  definitions: [{ name: "app_send_file", description: "Send a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
  instructions: "Use native App tools.", executionInstructions: "Execution contract.", turnInstructions: "Private current turn.",
  isRegistered: async () => false, register: vi.fn(async () => {}),
  call: vi.fn(async () => ({ text: "sent exact bytes" })),
});
async function bridge(app = tools()) {
  const controller = new AbortController(), value = new CursorAppTools(app, controller.signal), spec = await value.start();
  value.bind("native-session"); cleanup.push(() => value.close());
  const send = async (method: string, params: unknown = {}, headers: Record<string, string> = {}) => {
    const response = await fetch(spec.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: spec.headers[0].value, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { status: response.status, body: response.status === 200 ? await response.json() as any : undefined };
  };
  return { value, spec, send, app, controller };
}
function grant(value: CursorAppTools, id: string, args: unknown, started = true) {
  value.observe({ sessionUpdate: "tool_call", toolCallId: id, rawInput: { providerIdentifier: value.name, toolName: "app_send_file", args } });
  if (started) value.observe({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" });
}
async function adapter() {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-cursor-features-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const value = new CursorAcpAdapter({ command: "fixture", workspacePath: root, childEnv: { ...process.env, CURSOR_FIXTURE_FEATURES: "1" },
    spawn: (_command, argv, options) => spawn(process.execPath, [path.resolve("tests/fixtures/cursor-acp.mjs"), ...argv], options), cancelTimeoutMs: 100 });
  cleanup.push(() => value.destroy());
  return { value, root };
}

it("requires bearer authentication and rejects browser-origin MCP requests", async () => {
  const b = await bridge();
  expect((await b.send("tools/list", {}, { Authorization: "Bearer invalid" })).status).toBe(403);
  expect((await b.send("tools/list", {}, { Origin: "https://example.invalid" })).status).toBe(403);
  expect((await b.send("initialize", { protocolVersion: "2025-03-26" })).body.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
  expect((await b.send("tools/list")).body.result.tools).toEqual(b.app.definitions);
  await b.value.ready; expect(b.value.available).toBe(true);
});

it("matches complete foreground arguments, waits for start evidence, and executes a duplicate only once", async () => {
  const b = await bridge(), args = { path: "artifact.txt" };
  grant(b.value, "native-call", args, false);
  const call = b.send("tools/call", { name: "app_send_file", arguments: args });
  await new Promise(resolve => setTimeout(resolve, 30)); expect(b.app.call).not.toHaveBeenCalled();
  b.value.observe({ toolCallId: "native-call", status: "in_progress" });
  const [a, c] = await Promise.all([call, b.send("tools/call", { name: "app_send_file", arguments: args })]);
  expect(a.body.result.content[0].text).toBe("sent exact bytes"); expect(c.body.result).toEqual(a.body.result);
  expect(b.app.call).toHaveBeenCalledTimes(1);
  expect(b.app.call).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "native-session", callId: "native-call", arguments: args }));
});

it("does not grant on partial, mismatched, ended, or changed native calls", async () => {
  const b = await bridge();
  grant(b.value, "partial", { path: "partial.txt" }, false);
  grant(b.value, "changed", { path: "before.txt" });
  b.value.observe({ toolCallId: "changed", rawInput: { providerIdentifier: b.value.name, toolName: "app_send_file", args: { path: "after.txt" } } });
  grant(b.value, "ended", { path: "ended.txt" }); b.value.observe({ toolCallId: "ended", status: "completed" });
  const results = await Promise.all(["partial.txt", "before.txt", "after.txt", "ended.txt", "foreign.txt"].map(file => b.send("tools/call", { name: "app_send_file", arguments: { path: file } })));
  expect(results.every(result => result.body.result.isError === true)).toBe(true);
  expect(b.app.call).not.toHaveBeenCalled();
});

it("revokes calls and releases handshake waits when the foreground turn ends", async () => {
  const app = tools(); let signal: AbortSignal | undefined;
  app.call = vi.fn(async input => { signal = input.abortSignal; return await new Promise(resolve => input.abortSignal.addEventListener("abort", () => resolve({ text: "cancelled", isError: true }), { once: true })); });
  const b = await bridge(app); grant(b.value, "in-flight", { path: "file.txt" });
  const call = b.send("tools/call", { name: "app_send_file", arguments: { path: "file.txt" } }).catch(() => undefined);
  await vi.waitFor(() => expect(signal).toBeDefined()); b.controller.abort();
  await b.value.ready; expect(b.value.available).toBe(false); expect(signal?.aborted).toBe(true); await call;
});

it("rejects ambiguous native calls and cancels the exact MCP request", async () => {
  const b = await bridge(), args = { path: "ambiguous.txt" };
  grant(b.value, "a", args); grant(b.value, "b", args);
  expect((await b.send("tools/call", { name: "app_send_file", arguments: args })).body.result.isError).toBe(true);
  expect(b.app.call).not.toHaveBeenCalled();
  b.value.observe({ toolCallId: "b", status: "completed" });
  let signal: AbortSignal | undefined;
  b.app.call = vi.fn(async input => { signal = input.abortSignal; return new Promise(resolve => input.abortSignal.addEventListener("abort", () => resolve({ text: "cancelled", isError: true }), { once: true })); });
  const result = b.send("tools/call", { name: "app_send_file", arguments: args });
  await vi.waitFor(() => expect(signal).toBeDefined());
  await fetch(b.spec.url, { method: "POST", headers: { Authorization: b.spec.headers[0].value, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }) });
  expect((await result).body.result.isError).toBe(true); expect(signal?.aborted).toBe(true);
});

it("revokes App dispatch after children share the native MCP lease", async () => {
  const b = await bridge(); grant(b.value, "root", { path: "root.txt" });
  expect(b.value.ownsCall("root")).toBe(true); b.value.fenceChildren();
  expect(b.value.ownsCall("root")).toBe(false);
  expect((await b.send("tools/call", { name: "app_send_file", arguments: { path: "root.txt" } })).body.result.isError).toBe(true);
  expect(b.app.call).not.toHaveBeenCalled();
});

it("injects App tools into both new and loaded native sessions without replaying a model turn", async () => {
  const { value } = await adapter(), app = tools();
  const first = await value.sendUserMessage((await value.createSession()).sessionId, { text: "native-app", files: [], appPlatformTools: app });
  expect(first.text).toContain("sent exact bytes");
  const second = await value.sendUserMessage(first.sessionId!, { text: "native-app", files: [], appPlatformTools: app });
  expect(second.text).toContain("sent exact bytes"); expect(app.call).toHaveBeenCalledTimes(2);
  expect(app.register).toHaveBeenCalledWith(first.sessionId);
  expect((await value.listTasks(first.sessionId!)).tasks).toEqual([]);
});

it("tracks scoped children and cancels only a child with explicit native authority", async () => {
  const { value } = await adapter(), controller = new AbortController(), events: EngineStreamEvent[] = [];
  let sessionId = "";
  const run = value.sendUserMessage((await value.createSession()).sessionId, { text: "children", files: [], abortSignal: controller.signal,
    onEngineEvent: event => { events.push(event); if (event.type === "session") sessionId = event.sessionId!; } });
  const stopped = expect(run).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(async () => expect((await value.listTasks(sessionId)).tasks).toHaveLength(2));
  const snapshot = engineTaskSnapshotSchema.parse(await value.listTasks(sessionId));
  const alpha = snapshot.tasks.find(task => task.label === "Alpha")!, beta = snapshot.tasks.find(task => task.label === "Beta")!;
  expect(alpha.canStop).toBe(true); expect(beta.canStop).toBe(false);
  expect(await value.stopTask(sessionId, { taskId: beta.id })).toEqual({ outcome: "rejected", reason: "unsupported" });
  expect(await value.stopTask(sessionId, { taskId: alpha.id })).toEqual({ outcome: "accepted" });
  expect((await value.listTasks(sessionId)).tasks.find(task => task.id === beta.id)?.status).toBe("running");
  expect(events.filter(event => event.type === "assistant_text").map(event => event.text).join("")).toBe("Children started");
  expect(events.filter(event => event.type === "scoped")).toHaveLength(3);
  controller.abort(); await stopped;
  expect((await value.listTasks(sessionId)).tasks.find(task => task.id === beta.id)).toMatchObject({ status: "unknown", canStop: false });
  expect(await value.stopTask(sessionId, { taskId: alpha.id })).toEqual({ outcome: "rejected", reason: "stale" });
});

it("keeps ownership immutable, bounds task inventory, and never fabricates terminal success", () => {
  const events: EngineStreamEvent[] = [], tasks = new CursorTasks("root", event => events.push(event), true);
  tasks.update("foreign", { sessionUpdate: "subagent_spawned", subagentSessionId: "bad" });
  tasks.update("root", { sessionUpdate: "subagent_spawned", subagentSessionId: "a", capabilities: { cancel: {} } });
  tasks.update("a", { sessionUpdate: "subagent_spawned", subagentSessionId: "nested" });
  tasks.update("root", { sessionUpdate: "subagent_state_update", subagentSessionId: "nested", state: "completed" });
  expect(tasks.child("nested")?.task.status).toBe("running");
  for (let n = 0; n < 150; n++) tasks.update("root", { sessionUpdate: "subagent_spawned", subagentSessionId: `child-${n}` });
  expect(tasks.snapshot().tasks).toHaveLength(128);
  tasks.close(); expect(tasks.snapshot().tasks.every(task => task.status === "unknown" && !task.canStop)).toBe(true);
  expect(events.filter(event => event.type === "background_task_finished")).toHaveLength(128);
});

it("handles modern child state updates and reacquires lifecycle ownership when resumed", () => {
  const events: EngineStreamEvent[] = [], tasks = new CursorTasks("root", event => events.push(event), true);
  tasks.update("root", { sessionUpdate: "subagent_update", sessionId: "modern", capabilities: { cancel: {} }, state: { state: "running" } });
  tasks.update("root", { sessionUpdate: "subagent_update", sessionId: "modern", state: { state: "idle", stopReason: { stopReason: "end_turn" } } });
  expect(tasks.snapshot().tasks[0]).toMatchObject({ status: "done", canStop: false });
  tasks.update("root", { sessionUpdate: "subagent_update", sessionId: "modern", state: { state: "running" } });
  expect(tasks.snapshot().tasks[0]).toMatchObject({ status: "running", canStop: true });
  expect(events.filter(event => event.type === "background_task_started")).toHaveLength(2);
  tasks.close(); tasks.close();
  expect(events.filter(event => event.type === "background_task_finished")).toHaveLength(2);
});

it("records root prompt usage once, reads context passively, and excludes loaded history", async () => {
  const { value, root } = await adapter();
  const first = await value.sendUserMessage((await value.createSession()).sessionId, { text: "usage", files: [] });
  expect(first.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedTokens: 3, costUsd: 0.5 });
  expect(await value.getContextUsage(first.sessionId!, { passive: true })).toEqual({ pressureTokens: 120, contextWindow: 1000 });
  expect(await value.getContextUsage(first.sessionId!, { workspaceOverride: path.dirname(root), passive: true })).toBeNull();
  expect(await value.getContextUsage(first.sessionId!, { workspaceOverride: path.join(root, "missing"), passive: true })).toBeNull();
  const second = await value.sendUserMessage(first.sessionId!, { text: "usage", files: [] });
  expect(second.usage).toEqual(first.usage);
  const error = await value.sendUserMessage(first.sessionId!, { text: "usage-stop", files: [] }).catch(error => error);
  expect(error.name).toBe("AbortError"); expect(failedTurnUsage(error)).toEqual(first.usage);
  const listenerError = await value.sendUserMessage(first.sessionId!, { text: "usage", files: [], onEngineEvent: event => { if (event.type === "result") throw new Error("result listener failed"); } }).catch(error => error);
  expect(listenerError.message).toBe("result listener failed"); expect(failedTurnUsage(listenerError)).toEqual(first.usage);
});

it("rejects invalid telemetry and never treats context size, credits or historical cost as billed tokens", () => {
  const usage = new CursorUsage(false);
  usage.update({ used: 100, size: 1000, cost: { currency: "USD", amount: 99 } }, false);
  expect(usage.result({})).toBeUndefined();
  usage.update({ used: -1, size: Infinity, cost: { currency: "credits", amount: 9999 } }, false);
  expect(usage.context).toEqual({ pressureTokens: 100, contextWindow: 1000 });
  expect(usage.result({ usage: { inputTokens: NaN, outputTokens: 1 } })).toBeUndefined();
  expect(usage.result({ usage: { inputTokens: 1, outputTokens: 2 } })).toEqual({ inputTokens: 1, outputTokens: 2 });
  const reset = new CursorUsage(true);
  reset.update({ cost: { currency: "USD", amount: 8 } }, false);
  reset.update({ cost: { currency: "USD", amount: 2 } }, false);
  reset.update({ cost: { currency: "USD", amount: 9 } }, false);
  expect(reset.result({ usage: { inputTokens: 1, outputTokens: 2 } })?.costUsd).toBeUndefined();
});
