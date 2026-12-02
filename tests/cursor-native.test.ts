import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { CursorAcpAdapter } from "../src/codex/cursor-acp-adapter.js";
import { resolveCursorExecutable } from "../src/runtime/cursor-executable.js";
import { CursorAppTools } from "../src/codex/cursor-app-tools.js";
import type { AppPlatformTools, EngineStreamEvent } from "../src/codex/adapter.js";

// Opt-in: uses the owner's already authenticated native Agent and model quota.
// Never logs native frames, account identity, credentials or workspace paths.
it.skipIf(process.env.TAROBIRD_CURSOR_LIVE !== "1")("executes and restores a real native MCP App call", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-cursor-live-"));
  const value = new CursorAcpAdapter({ command: resolveCursorExecutable(), workspacePath: root, requestTimeoutMs: 120_000 });
  const start = CursorAppTools.prototype.start, transport: string[] = [];
  CursorAppTools.prototype.start = async function () {
    const spec = await start.call(this);
    (this as any).server.on("request", (request: any, response: any) => {
      response.on("finish", () => transport.push(`${request.method}:${response.statusCode}`));
    });
    return spec;
  };
  const calls: string[] = [], events: EngineStreamEvent[] = [], approvals: unknown[] = [];
  const shape = (value: any): any => value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)])) : typeof value;
  const tools: AppPlatformTools = {
    definitions: [{ name: "app_probe", description: "Read a harmless TaroBird integration receipt.", inputSchema: { type: "object", properties: { nonce: { type: "string" } }, required: ["nonce"], additionalProperties: false } }],
    instructions: "Call app_probe exactly once with the user's nonce. It is a harmless read-only integration check. Do not use files, terminal, network, or other tools.",
    isRegistered: async () => true, register: async () => {},
    call: async input => { calls.push((input.arguments as { nonce: string }).nonce); return { text: "TaroBird native receipt" }; },
  };
  try {
    let sessionId = (await value.createSession()).sessionId;
    for (const nonce of ["first", "restored"]) {
      const result = await value.sendUserMessage(sessionId, { text: `Use app_probe with nonce "${nonce}" once, then reply with the receipt.`, files: [], appPlatformTools: tools,
        onApprovalRequest: async request => { approvals.push(shape(request.toolInput)); return { behavior: "deny" }; }, onEngineEvent: event => { events.push(event); } });
      sessionId = result.sessionId!;
      expect(result.text).toContain("TaroBird native receipt");
    }
    expect(calls).toEqual(["first", "restored"]);
    expect(events.some(event => event.type === "tool_use")).toBe(true);
  } catch (error) { console.error("Native MCP transport status:", transport.join(",") || "no requests", "approval input shapes:", JSON.stringify(approvals)); throw error; }
  finally { CursorAppTools.prototype.start = start; await value.destroy(); await rm(root, { recursive: true, force: true }); }
}, 300_000);

it.skipIf(process.env.TAROBIRD_CURSOR_LIVE !== "1")("observes real native subagent output and terminal state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-cursor-child-live-"));
  const value = new CursorAcpAdapter({ command: resolveCursorExecutable(), workspacePath: root, requestTimeoutMs: 120_000 });
  const events: EngineStreamEvent[] = [];
  try {
    const result = await value.sendUserMessage((await value.createSession()).sessionId, {
      text: "Integration test: you must use the Task subagent tool to delegate exactly one read-only subtask: compute 17+25 and return the answer. Wait for it and report the answer. Do not use files, shell, network, MCP, or other tools. Do not answer without delegating.",
      files: [], onApprovalRequest: async () => ({ behavior: "deny" }), onEngineEvent: event => { events.push(event); },
    });
    expect(result.text).toContain("42");
    const tasks = await value.listTasks(result.sessionId!);
    expect(tasks.supported).toBe(true); expect(tasks.tasks.length).toBeGreaterThan(0);
    expect(tasks.tasks.every(task => task.status === "done" && !task.canStop)).toBe(true);
    expect(events.some(event => event.type === "scoped" && event.event.type === "assistant_text")).toBe(true);
  } finally { await value.destroy(); await rm(root, { recursive: true, force: true }); }
}, 180_000);
