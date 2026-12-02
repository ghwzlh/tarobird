// Isolated official-protocol peer: never contacts Cursor or reads user state.
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "status") {
  console.log(JSON.stringify({ isAuthenticated: process.env.CURSOR_FIXTURE_LOGIN !== "0" }));
  process.exit(0);
}
if (args[0] === "--list-models") { console.log("auto - Auto (default)\nmodel-a - Model A\nmodel-b - Model B"); process.exit(0); }
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : "native-default";
const record = value => appendFileSync(path.join(process.cwd(), "requests.jsonl"), JSON.stringify(value) + "\n");
record({ method: "spawn", model, pid: process.pid });
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const reply = (id, result) => send({ id, result });
const event = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
let authenticated = false, pendingPrompt, nativeSession, next = 900;
let appServer, freshSession;
const features = process.env.CURSOR_FIXTURE_FEATURES === "1";
const mcp = async (method, params = {}) => {
  const response = await fetch(appServer.url, { method: "POST", headers: { "Content-Type": "application/json", ...Object.fromEntries(appServer.headers.map(header => [header.name, header.value])) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++next, method, params }) });
  return (await response.json()).result;
};
const waiters = new Map();
const ask = (method, params) => new Promise(resolve => { const id = ++next; waiters.set(id, resolve); send({ id, method, params }); });
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line), { id, method, params } = message;
  record(message);
  if (!method) { waiters.get(id)?.(message.result); waiters.delete(id); continue; }
  if (method === "initialize") {
    if (process.env.CURSOR_FIXTURE_SLOW_INIT === "1") continue;
    reply(id, { protocolVersion: 1, authMethods: [{ id: "cursor_login" }], agentCapabilities: { loadSession: true, ...(features ? { mcpCapabilities: { http: true } } : {}), sessionCapabilities: { list: {}, ...(features ? { subagents: {} } : {}) } } });
  }
  else if (method === "authenticate") { authenticated = true; reply(id, {}); }
  else if (method === "session/list") reply(id, { sessions: readdirSync(process.cwd()).filter(file => /^[0-9a-f-]{36}\.json$/.test(file)).map(file => ({ sessionId: file.slice(0, -5), cwd: process.cwd(), title: "Demo session", updatedAt: "2026-11-28T00:00:00Z" })) });
  else if (method === "session/new" || method === "session/load") {
    if (!authenticated) { send({ id, error: { code: -32000, message: "Authentication required" } }); continue; }
    nativeSession = method === "session/new" ? randomUUID() : params.sessionId;
    freshSession = method === "session/new";
    const file = path.join(process.cwd(), nativeSession + ".json");
    if (method === "session/load" && !existsSync(file)) { send({ id, error: { code: -32602, message: "Session not found" } }); continue; }
    if (method === "session/new") writeFileSync(file, "[]");
    else event(nativeSession, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Old history must not stream" } });
    if (features && method === "session/load") {
      event(nativeSession, { sessionUpdate: "usage_update", used: 90, size: 1000, cost: { currency: "USD", amount: 7 } });
      event(nativeSession, { sessionUpdate: "subagent_spawned", subagentSessionId: "historical-child", name: "Old child", capabilities: { cancel: {} } });
    }
    appServer = params.mcpServers?.[0];
    if (appServer) { await mcp("initialize", { protocolVersion: "2025-03-26" }); await mcp("tools/list"); }
    reply(id, { ...(method === "session/new" ? { sessionId: nativeSession } : {}), models: { currentModelId: model } });
  } else if (method === "session/cancel") {
    if (features && params.sessionId === "child-a") { event(nativeSession, { sessionUpdate: "subagent_state_update", subagentSessionId: "child-a", state: "cancelled" }); continue; }
    if (pendingPrompt && !pendingPrompt.ignore) { reply(pendingPrompt.id, { stopReason: "cancelled" }); pendingPrompt = undefined; }
  } else if (method === "session/prompt") {
    const text = params.prompt.filter(p => p.type === "text").at(-1).text;
    const file = path.join(process.cwd(), nativeSession + ".json"), history = JSON.parse(readFileSync(file, "utf8"));
    history.push(text); writeFileSync(file, JSON.stringify(history));
    if (text === "malformed") { process.stdout.write("not json\n"); continue; }
    if (text === "exit") process.exit(8);
    pendingPrompt = { id, ignore: text === "ignore-cancel" };
    if (["wait", "ignore-cancel", "timeout"].includes(text)) { event(nativeSession, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started" } }); continue; }
    void (async () => {
      let result = "";
      if (text === "permission") result = JSON.stringify(await ask("session/request_permission", { sessionId: nativeSession, toolCall: { title: "Write file", rawInput: { path: "demo.txt" } }, options: [{ kind: "allow_once", optionId: "yes" }, { kind: "allow_always", optionId: "always" }, { kind: "reject_once", optionId: "no" }] }));
      else if (text === "question") result = JSON.stringify(await ask("cursor/ask_question", { toolCallId: "q", questions: [{ id: "q1", prompt: "Choose", options: [{ id: "a", label: "Alpha, one" }, { id: "b", label: "Beta" }], allowMultiple: true }] }));
      else if (text === "plan") result = JSON.stringify(await ask("cursor/create_plan", { toolCallId: "p", name: "Demo", plan: "1. Inspect\n2. Verify", todos: [] }));
      else if (text === "history") result = JSON.stringify(history);
      else if (text === "native-app") {
        const args = { path: path.join(process.cwd(), "artifact.txt"), kind: "file" };
        event(nativeSession, { sessionUpdate: "tool_call", toolCallId: "app-1", title: "App file", rawInput: { providerIdentifier: appServer.name, toolName: "app_send_file", args } });
        const permission = await ask("session/request_permission", { sessionId: nativeSession, toolCall: { toolCallId: "app-1", title: "App file", kind: "other", status: "pending" }, options: [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }] });
        if (permission.outcome.optionId !== "yes") throw new Error("App permission denied");
        event(nativeSession, { sessionUpdate: "tool_call_update", toolCallId: "app-1", status: "in_progress" });
        result = JSON.stringify(await mcp("tools/call", { name: "app_send_file", arguments: args }));
      }
      else if (text === "children") {
        for (const [child, label] of [["child-a", "Alpha"], ["child-b", "Beta"]]) {
          event(nativeSession, { sessionUpdate: "subagent_spawned", subagentSessionId: child, name: label, capabilities: child === "child-a" ? { cancel: {} } : {} });
          event(child, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: label + " private output" } });
        }
        event(nativeSession, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Children started" } });
        return;
      }
      else if (text === "usage" || text === "usage-stop") {
        event(nativeSession, { sessionUpdate: "usage_update", used: 120, size: 1000, cost: { currency: "USD", amount: freshSession ? 0.5 : 7.5 } });
        // Context pressure is deliberately different from billed input tokens.
        event("foreign-child", { sessionUpdate: "usage_update", used: 9999, size: 10000 });
        event(nativeSession, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Metered reply" } });
        reply(id, { stopReason: text === "usage-stop" ? "cancelled" : "end_turn", usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 } });
        pendingPrompt = undefined; return;
      }
      else result = `Hello 世界 · ${model}`;
      if (!pendingPrompt || pendingPrompt.id !== id) return;
      event(nativeSession, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
      event(nativeSession, { sessionUpdate: "tool_call", toolCallId: "tool", title: "Read", rawInput: { path: "demo.txt" } });
      event(nativeSession, { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed", content: [{ type: "content", content: { type: "text", text: "Read done" } }] });
      event(nativeSession, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.slice(0, 3) } });
      event(nativeSession, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.slice(3) } });
      reply(id, { stopReason: "end_turn" }); pendingPrompt = undefined;
    })();
  }
}
