import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CursorAcpClient, type AcpRecord, type CursorSpawn } from "./cursor-acp-client.js";
import { readValidatedConfigFile, resolveEngineOverride } from "../state/instance-config.js";
import { resolveApprovalModeForEngine } from "../state/approval-mode.js";
import { renderPrivateTurnInstructions } from "./turn-instructions.js";
import { requireCursorLogin } from "../runtime/cursor-command.js";
import { isLogicalSessionId } from "../runtime/logical-session.js";
import { failedTurnUsage, withFailedTurnUsage, type AdapterUsage, type CodexAdapter, type CodexUserMessageInput, type EngineApprovalDecision, type EngineStreamEvent, type ExternalSessionInfo, type EngineContextUsage, type EngineTaskSnapshot, type EngineTaskControlResult, type ScopedEngineEvent } from "./adapter.js";
import { CursorTasks } from "./cursor-tasks.js";
import { CursorUsage } from "./cursor-usage.js";
import { CursorAppTools } from "./cursor-app-tools.js";

type Turn = { input: CodexUserMessageInput; controller: AbortController; text: string; events: Promise<void> };
type Worker = { client: CursorAcpClient; sessionId: string; cwd: string; mode: string; turn?: Turn; loading: boolean; tasks?: CursorTasks; usage: CursorUsage; app?: CursorAppTools };
type Options = { command: string; workspacePath: string; configPath?: string; childEnv?: NodeJS.ProcessEnv; spawn?: CursorSpawn; cancelTimeoutMs?: number; requestTimeoutMs?: number };

function abortError(): Error { return new DOMException("Cursor task stopped", "AbortError"); }
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// App/CLI multi-select replies are comma-joined labels; labels can themselves
// contain commas, so match complete native labels instead of splitting blindly.
function joinedOptions(text: string, options: AcpRecord[]): AcpRecord[] | undefined {
  const memo = new Map<number, AcpRecord[] | undefined>();
  const visit = (offset: number): AcpRecord[] | undefined => {
    if (offset === text.length) return [];
    if (memo.has(offset)) return memo.get(offset);
    memo.set(offset, undefined);
    for (const option of options) {
      if (!option.label || !text.startsWith(option.label, offset)) continue;
      const end = offset + option.label.length;
      const tail = end === text.length ? [] : text.slice(end, end + 2) === ", " ? visit(end + 2) : undefined;
      if (tail) { const result = [option, ...tail]; memo.set(offset, result); return result; }
    }
    return undefined;
  };
  return visit(0);
}

/** Cursor official ACP. Optional native capabilities remain unavailable until verified. */
export class CursorAcpAdapter implements CodexAdapter {
  readonly bridgeInstructionMode = "generic-file-blocks" as const;
  private workers = new Map<string, Worker>();
  private connections = new Set<CursorAcpClient>();
  private opening = new Set<string>();
  private taskHistory = new Map<string, EngineTaskSnapshot>();
  private contexts = new Map<string, { cwd: string; value: EngineContextUsage }>();
  private lifetime = new AbortController();
  private disposed = false;
  constructor(private readonly options: Options) {}

  async createSession(): Promise<{ sessionId: string }> {
    if (this.disposed) throw new Error("Cursor adapter is closed");
    const sessionId = `tarobird-cursor-new:${randomUUID()}`;
    return { sessionId };
  }

  private async connect(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, model?: string) {
    if (signal.aborted || this.disposed) throw abortError();
    await requireCursorLogin(this.options.command, env, cwd, signal, this.options.spawn);
    if (signal.aborted || this.disposed) throw abortError();
    const client = new CursorAcpClient(this.options.command, env, cwd, this.options.spawn, model);
    this.connections.add(client);
    const abort = () => { void client.close(); };
    signal.addEventListener("abort", abort, { once: true });
    const release = async () => { signal.removeEventListener("abort", abort); await client.close(); this.connections.delete(client); };
    try {
      if (signal.aborted) abort();
      // The installed Agent's older ACP schema strips top-level subagents; its
      // documented extension marker in _meta survives that parser. Send both.
      const init = await client.request("initialize", { protocolVersion: 1, clientInfo: { name: "tarobird", version: "1" }, clientCapabilities: { subagents: {}, _meta: { subagents: true } } });
      if (init.protocolVersion !== 1) throw new Error("Unsupported Cursor ACP protocol version");
      await client.request("authenticate", { methodId: "cursor_login" });
      return { client, init, release, detachAbort: () => signal.removeEventListener("abort", abort) };
    } catch (error) { await release(); throw error; }
  }

  private async sessions(client: CursorAcpClient, init: AcpRecord, cwd: string, limit: number): Promise<ExternalSessionInfo[]> {
    if (!init.agentCapabilities?.sessionCapabilities?.list) throw new Error("Cursor session listing unsupported; update Cursor Agent");
    const result: ExternalSessionInfo[] = [], seen = new Set<string>();
    const samePath = (file: string) => process.platform === "win32" ? file.toLowerCase() === cwd.toLowerCase() : file === cwd;
    let cursor: string | undefined;
    for (let page = 0; page < 10 && result.length < limit; page++) {
      const response = await client.request("session/list", { cwd, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(response.sessions) || response.sessions.length > 1000) throw new Error("Invalid Cursor session list");
      for (const session of response.sessions) {
        if (!session || typeof session.sessionId !== "string" || !session.sessionId || session.sessionId.length > 512 || typeof session.cwd !== "string" || !path.isAbsolute(session.cwd) || result.some(s => s.sessionId === session.sessionId)) continue;
        const physical = await realpath(session.cwd).catch(() => "");
        if (!samePath(physical)) continue;
        result.push({ sessionId: session.sessionId, cwd: physical, ...(typeof session.title === "string" ? { title: session.title } : {}), ...(typeof session.updatedAt === "string" ? { updatedAt: session.updatedAt } : {}) });
        if (result.length >= limit) break;
      }
      if (!response.nextCursor) break;
      if (typeof response.nextCursor !== "string" || response.nextCursor.length > 4096 || seen.has(response.nextCursor)) throw new Error("Invalid Cursor session pagination");
      cursor = response.nextCursor; seen.add(cursor);
    }
    return result;
  }

  async listExternalSessions(input?: { cwd?: string; limit?: number }): Promise<ExternalSessionInfo[]> {
    const cwd = await realpath(input?.cwd ?? this.options.workspacePath);
    const connection = await this.connect(cwd, this.options.childEnv ?? process.env, this.lifetime.signal);
    try { return await this.sessions(connection.client, connection.init, cwd, Math.min(200, Math.max(1, input?.limit ?? 20))); }
    finally { await connection.release(); }
  }

  async validateExternalSession(sessionId: string, input?: { workspaceOverride?: string }): Promise<ExternalSessionInfo> {
    const cwd = await realpath(input?.workspaceOverride ?? this.options.workspacePath);
    if (this.workers.has(sessionId) || this.opening.has(sessionId)) throw new Error("Cursor session is busy");
    const connection = await this.connect(cwd, this.options.childEnv ?? process.env, this.lifetime.signal);
    try {
      if (!connection.init.agentCapabilities?.loadSession) throw new Error("Cursor session validation unsupported; update Cursor Agent");
      const session = (await this.sessions(connection.client, connection.init, cwd, 200)).find(s => s.sessionId === sessionId);
      if (!session) throw new Error("Cursor session not found in this workspace");
      await connection.client.request("session/load", { sessionId, cwd, mcpServers: [] });
      return session;
    } finally { await connection.release(); }
  }

  private async open(sessionId: string, input: CodexUserMessageInput, model?: string): Promise<Worker> {
    if (this.disposed) throw new Error("Cursor adapter is closed");
    const cwd = input.workspaceOverride ?? this.options.workspacePath;
    await mkdir(cwd, { recursive: true });
    const env = { ...(this.options.childEnv ?? process.env), ...input.extraEnv };
    const { client, init, detachAbort } = await this.connect(cwd, env, input.abortSignal!, model);
    const fresh = /^tarobird-cursor-new:[0-9a-f-]{36}$/.test(sessionId) || isLogicalSessionId(sessionId);
    const worker: Worker = { client, sessionId, cwd, loading: true, mode: "normal", usage: new CursorUsage(fresh) };
    const current = worker;
    client.onRequest = (method, params) => this.handleRequest(current, method, params);
    client.onNotification = (method, params) => {
      if (method === "session/update") {
        if (params.sessionId === current.sessionId && params.update?.sessionUpdate === "usage_update") current.usage.update(params.update, current.loading);
        if (!current.loading && current.tasks?.owns(params.sessionId)) this.update(current, params.update, params.sessionId);
      }
    };
    const abort = () => { void client.close(); };
    input.abortSignal?.addEventListener("abort", abort, { once: true });
    if (input.abortSignal?.aborted) abort();
    try {
      if (!fresh && !init.agentCapabilities?.loadSession) throw new Error("Cursor CLI does not support restoring this session; update Cursor Agent");
      let tools = input.appPlatformTools;
      if (!fresh && tools?.forSession) tools = await tools.forSession(sessionId) ?? tools;
      const mcpServers: AcpRecord[] = [];
      if (tools && init.agentCapabilities?.mcpCapabilities?.http === true) {
        current.app = new CursorAppTools(tools, input.abortSignal!);
        mcpServers.push(await current.app.start());
      }
      const loaded = await client.request(fresh ? "session/new" : "session/load", { cwd, mcpServers, ...(!fresh ? { sessionId } : {}) });
      if (fresh && (typeof loaded.sessionId !== "string" || !loaded.sessionId)) throw new Error("Cursor returned no native session ID");
      current.sessionId = fresh ? loaded.sessionId : sessionId;
      current.tasks = new CursorTasks(current.sessionId, event => this.emit(current, event), !!init.agentCapabilities?.sessionCapabilities?.subagents);
      if (current.app) {
        current.app.bind(current.sessionId);
      }
      current.loading = false;
      this.workers.set(sessionId, current);
      this.workers.set(current.sessionId, current);
      await input.onEngineEvent?.({ type: "session", sessionId: current.sessionId });
      return current;
    } catch (error) {
      await current.app?.close();
      await client.close(); this.connections.delete(client);
      for (const [key, value] of this.workers) if (value === current) this.workers.delete(key);
      throw error;
    }
    finally { input.abortSignal?.removeEventListener("abort", abort); detachAbort(); }
  }

  async sendUserMessage(sessionId: string, input: CodexUserMessageInput) {
    input = { ...input, abortSignal: AbortSignal.any([this.lifetime.signal, ...(input.abortSignal ? [input.abortSignal] : [])]) };
    if (input.abortSignal?.aborted) throw abortError();
    // Native IDs are published before their turn starts. Reserve both aliases
    // throughout startup so an event callback cannot open a second worker.
    if (this.opening.has(sessionId) || this.workers.has(sessionId)) throw new Error("Cursor session is busy");
    this.opening.add(sessionId);
    let worker: Worker;
    let config: Awaited<ReturnType<typeof readValidatedConfigFile>>;
    try {
      config = this.options.configPath ? await readValidatedConfigFile(this.options.configPath, { forExecution: true }) : {};
      const selection = resolveEngineOverride("cursor", config, input.engineOverride);
      worker = await this.open(sessionId, input, selection.model);
    } catch (error) { if (input.abortSignal?.aborted) throw abortError(); throw error; }
    finally { this.opening.delete(sessionId); }
    if (worker.turn) throw new Error("Cursor session is busy");
    const turn: Turn = { input, controller: new AbortController(), text: "", events: Promise.resolve() };
    worker.turn = turn;
    const abort = () => turn.controller.abort();
    input.abortSignal?.addEventListener("abort", abort, { once: true });
    if (input.abortSignal?.aborted) abort();
    let stopPromise: Promise<void> | undefined;
    const stop = () => stopPromise ??= (async () => {
      try { worker.client.notify("session/cancel", { sessionId: worker.sessionId }); } catch { /* close below */ }
      // Wait for a terminal prompt receipt; if it never arrives, terminate the
      // whole process tree and observe exit before allowing the next input.
      await Promise.race([settled, delay(this.options.cancelTimeoutMs ?? 2_000)]);
      if (!finished) await worker.client.close();
    })();
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    let finished = false;
    let usage: AdapterUsage | undefined;
    const onAbort = () => { void stop(); };
    turn.controller.signal.addEventListener("abort", onAbort, { once: true });
    if (turn.controller.signal.aborted) onAbort();
    try {
      worker.mode = resolveApprovalModeForEngine("cursor", config.approvalMode);
      if (turn.controller.signal.aborted) throw abortError();
      if (worker.app) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([worker.app.ready, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Cursor did not discover native App tools; no task was submitted")), 10_000); })]);
        } finally { clearTimeout(timer); }
        if (input.abortSignal?.aborted) throw abortError();
        if (!worker.app.available) throw new Error("Cursor native App tools closed before task submission");
        await worker.app.tools.register(worker.sessionId);
      }
      const prompt: AcpRecord[] = [];
      const instructions = worker.app
        ? [worker.app.tools.instructions, worker.app.tools.executionInstructions, worker.app.tools.turnInstructions, `Native App tools are provided by MCP server ${worker.app.name}. Use them only in this foreground turn. Creating any subagent revokes App tools for this entire turn because Cursor shares its MCP connection with children; App delivery must then wait for a new foreground turn. Subagents return artifacts to their parent.`].filter(Boolean).join("\n\n")
        : [input.instructions, input.turnInstructions].filter(Boolean).join("\n\n");
      if (instructions) prompt.push({ type: "text", text: renderPrivateTurnInstructions(instructions) });
      prompt.push({ type: "text", text: input.text });
      for (const file of input.files) {
        const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" } as Record<string, string>)[path.extname(file).toLowerCase()];
        if (mime) {
          if ((await stat(file)).size > 5 * 1024 * 1024) throw new Error("Cursor image exceeds 5 MiB");
          const bytes = await readFile(file);
          if (bytes.length > 5 * 1024 * 1024) throw new Error("Cursor image exceeds 5 MiB");
          prompt.push({ type: "image", mimeType: mime, data: bytes.toString("base64") });
        } else prompt.push({ type: "text", text: `Attached file on this host: ${file}` });
      }
      if (turn.controller.signal.aborted) throw abortError();
      const response = await worker.client.request("session/prompt", { sessionId: worker.sessionId, prompt }, input.disableRuntimeTimeout ? 0 : this.options.requestTimeoutMs ?? 60 * 60_000);
      usage = worker.usage.result(response);
      finished = true; finish();
      await turn.events;
      if (turn.controller.signal.aborted || response.stopReason === "cancelled") throw withFailedTurnUsage(abortError(), usage);
      if (response.stopReason !== "end_turn") throw withFailedTurnUsage(new Error(`Cursor task did not complete (${response.stopReason ?? "unknown"})`), usage);
      await input.onEngineEvent?.({ type: "result", text: turn.text, sessionId: worker.sessionId });
      return { text: turn.text, sessionId: worker.sessionId, ...(usage ? { usage } : {}) };
    } catch (error) {
      // Unknown request outcomes and pipe failures are never replayed. A new
      // turn may load the same durable session only after the old worker exits.
      if (!finished) await worker.client.close();
      if (turn.controller.signal.aborted) throw withFailedTurnUsage(abortError(), usage ?? failedTurnUsage(error));
      throw withFailedTurnUsage(error, usage);
    } finally {
      finished = true; finish();
      turn.controller.signal.removeEventListener("abort", onAbort);
      turn.controller.abort();
      await stopPromise;
      input.abortSignal?.removeEventListener("abort", abort);
      worker.tasks?.close();
      if (worker.tasks) this.remember(this.taskHistory, worker.sessionId, worker.tasks.snapshot());
      if (worker.usage.context) this.remember(this.contexts, worker.sessionId, { cwd: worker.cwd, value: worker.usage.context });
      await worker.app?.close();
      // Each turn loads the durable native session in a fresh worker. This also
      // reapplies model defaults/environment and bounds idle process ownership.
      await worker.client.close();
      this.connections.delete(worker.client);
      for (const [key, value] of this.workers) if (value === worker) this.workers.delete(key);
      worker.turn = undefined;
      try { await turn.events; } catch (error) { throw withFailedTurnUsage(error, usage); }
    }
  }

  private emit(worker: Worker, event: EngineStreamEvent): void {
    const turn = worker.turn;
    const lifecycle = event.type === "background_task_started" || event.type === "background_task_finished" || event.type === "scoped" && event.event.type === "scope_status";
    if (!turn || turn.controller.signal.aborted && !lifecycle) return;
    turn.events = turn.events.then(async () => { await turn.input.onEngineEvent?.(event); });
    // Keep listener failures observed until the main task can surface them.
    void turn.events.catch(() => { turn.controller.abort(); });
  }
  private update(worker: Worker, update: AcpRecord, sourceSession = worker.sessionId): void {
    const turn = worker.turn;
    if (!turn || !update) return;
    if (worker.tasks?.update(sourceSession, update)) {
      if (worker.tasks.snapshot().tasks.length) worker.app?.fenceChildren();
      return;
    }
    if (turn.controller.signal.aborted) return;
    const child = sourceSession !== worker.sessionId;
    if (!child && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) worker.app?.observe(update);
    const emit = (event: ScopedEngineEvent) => child ? worker.tasks?.emitChild(sourceSession, event) : this.emit(worker, event as EngineStreamEvent);
    const sessionId = worker.sessionId;
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      if (!child) { turn.text += update.content.text; turn.input.onProgress?.(turn.text); }
      emit({ type: "assistant_text", text: update.content.text, delta: true, sessionId });
    } else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      emit({ type: "thinking", text: update.content.text, delta: true, sessionId });
    } else if (update.sessionUpdate === "tool_call") {
      emit({ type: "tool_use", toolName: update.title ?? update.kind ?? "Cursor tool", toolUseId: update.toolCallId, toolInput: update.rawInput, sessionId });
    } else if (update.sessionUpdate === "tool_call_update" && ["completed", "failed"].includes(update.status)) {
      emit({ type: "tool_result", toolUseId: update.toolCallId, output: (update.content ?? []).map((part: AcpRecord) => part.content?.text ?? "").filter(Boolean).join("\n"), isError: update.status === "failed", sessionId });
    }
  }
  private async approve(worker: Worker, toolName: string, toolInput: unknown, scopes?: { once?: "once"; session?: "always" }): Promise<EngineApprovalDecision> {
    const turn = worker.turn;
    if (!turn || turn.controller.signal.aborted || !turn.input.onApprovalRequest) return { behavior: "deny" };
    const signal = turn.controller.signal;
    let onAbort!: () => void;
    const aborted = new Promise<EngineApprovalDecision>(resolve => { onAbort = () => resolve({ behavior: "deny" }); signal.addEventListener("abort", onAbort, { once: true }); });
    try {
      const result = await Promise.race([aborted, Promise.resolve().then(() => turn.input.onApprovalRequest!({ engine: "cursor", toolName, toolInput, cwd: worker.cwd, sessionId: worker.sessionId, abortSignal: signal, ...(scopes ? { approvalScopes: scopes } : {}) })).catch((): EngineApprovalDecision => ({ behavior: "deny" }))]);
      return signal.aborted ? { behavior: "deny" } : result;
    } finally { signal.removeEventListener("abort", onAbort); }
  }
  private async handleRequest(worker: Worker, method: string, params: AcpRecord): Promise<unknown> {
    if (params.sessionId && !worker.tasks?.owns(params.sessionId)) throw new Error("Foreign Cursor session");
    if (!worker.turn || worker.turn.controller.signal.aborted || worker.loading) return { outcome: { outcome: "cancelled" } };
    if (method === "session/request_permission") {
      const options: AcpRecord[] = Array.isArray(params.options) ? params.options.filter(o => o && typeof o.optionId === "string") : [];
      const once = options.find(option => option.kind === "allow_once");
      // Workers end after every turn. Offer only a one-time grant, because a
      // native process-wide allow_always grant cannot promise session scope.
      const raw = params.toolCall?.rawInput;
      // Native Agent's permission request may omit rawInput; its preceding
      // foreground tool_call already binds the opaque ID to this MCP server.
      const appTool = worker.app && worker.app.ownsCall(params.toolCall?.toolCallId);
      // Native App tools perform recipient/file authorization inside Host dispatch.
      // Children cannot borrow those conversation-bound tools.
      const decision = appTool ? { behavior: params.sessionId === worker.sessionId ? "allow" : "deny", scope: "once" } as EngineApprovalDecision
        : worker.mode === "bypass" ? { behavior: "allow", scope: "once" } as EngineApprovalDecision : await this.approve(worker, params.toolCall?.title ?? "Cursor tool", raw ?? params.toolCall, { ...(once ? { once: "once" as const } : {}) });
      const selected = decision.behavior === "allow" ? once : options.find(option => option.kind === "reject_once");
      return selected ? { outcome: { outcome: "selected", optionId: selected.optionId } } : { outcome: { outcome: "cancelled" } };
    }
    if (method === "cursor/ask_question") {
      const questions = params.questions;
      if (!Array.isArray(questions) || questions.length < 1 || questions.length > 20 || questions.some(q => !q || typeof q.id !== "string" || !q.id || typeof q.prompt !== "string" || !q.prompt || !Array.isArray(q.options) || !q.options.length || q.options.length > 50 || q.options.some((o: AcpRecord) => !o || typeof o.id !== "string" || !o.id || typeof o.label !== "string" || !o.label) || new Set(q.options.map((o: AcpRecord) => o.id)).size !== q.options.length) || new Set(questions.map(q => q.id)).size !== questions.length || new Set(questions.map(q => q.prompt)).size !== questions.length) throw new Error("Invalid Cursor questions");
      const decision = await this.approve(worker, "AskUserQuestion", { questions: questions.map(q => ({ question: q.prompt, header: q.id, options: q.options.map((o: AcpRecord) => ({ label: o.label, description: o.id })), multiSelect: !!q.allowMultiple, allowFreeText: false })) });
      if (decision.behavior !== "allow") return { outcome: { outcome: "cancelled" } };
      const raw = (decision.updatedInput as AcpRecord | undefined)?.answers ?? {};
      const answers = questions.map(q => {
        const value = raw[q.prompt] ?? raw[q.id];
        const selected = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
        let options = q.options.filter((o: AcpRecord) => selected.includes(o.id) || selected.includes(o.label));
        if (!options.length && q.allowMultiple && typeof value === "string") options = joinedOptions(value, q.options) ?? [];
        return { questionId: q.id, selectedOptionIds: options.map((o: AcpRecord) => o.id) };
      });
      if (answers.some((answer, i) => !answer.selectedOptionIds.length || !questions[i].allowMultiple && answer.selectedOptionIds.length > 1)) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "answered", answers } };
    }
    if (method === "cursor/create_plan") {
      const decision = await this.approve(worker, "Cursor plan approval", { name: params.name, overview: params.overview, plan: params.plan, todos: params.todos }, { once: "once" });
      return { outcome: { outcome: decision.behavior === "allow" ? "accepted" : "rejected" } };
    }
    // Some Agent versions send these documented notifications as extension requests.
    if (["cursor/task", "cursor/update_todos", "cursor/generate_image"].includes(method)) return {};
    throw new Error("Unsupported Cursor request");
  }
  private remember<T>(map: Map<string, T>, id: string, value: T): void {
    map.delete(id); map.set(id, value);
    while (map.size > 64) map.delete(map.keys().next().value!);
  }
  async listTasks(sessionId: string): Promise<EngineTaskSnapshot> {
    return this.workers.get(sessionId)?.tasks?.snapshot() ?? structuredClone(this.taskHistory.get(sessionId) ?? { supported: false, tasks: [] });
  }
  async stopTask(sessionId: string, input: { taskId: string }): Promise<EngineTaskControlResult> {
    const worker = this.workers.get(sessionId), child = worker?.tasks?.target(input.taskId);
    const known = worker?.tasks?.snapshot().tasks.find(task => task.id === input.taskId);
    if (known?.status === "running" && !known.canStop) return { outcome: "rejected", reason: "unsupported" };
    if (!child || !worker?.turn || worker.turn.controller.signal.aborted) return { outcome: "rejected", reason: "stale" };
    try {
      worker.client.notify("session/cancel", { sessionId: child.sessionId });
      const confirmed = await worker.tasks!.waitForTerminal(child, this.options.cancelTimeoutMs ?? 2_000);
      return confirmed && child.task.status === "stopped" ? { outcome: "accepted" } : { outcome: "unknown", reason: "uncertain" };
    } catch { return { outcome: "unknown", reason: "uncertain" }; }
  }
  async getContextUsage(sessionId: string, input?: { workspaceOverride?: string; passive?: boolean }): Promise<EngineContextUsage | null> {
    const worker = this.workers.get(sessionId), saved = this.contexts.get(sessionId);
    const cwd = worker?.cwd ?? saved?.cwd;
    if (input?.workspaceOverride && cwd) {
      const requested = await realpath(input.workspaceOverride).catch(() => ""), bound = await realpath(cwd).catch(() => "");
      if (!requested || !bound || (process.platform === "win32" ? requested.toLowerCase() !== bound.toLowerCase() : requested !== bound)) return null;
    }
    return structuredClone(worker?.usage.context ?? saved?.value ?? null);
  }
  hasPendingNativeWork(): boolean { return this.opening.size > 0 || [...this.workers.values()].some(worker => !!worker.turn); }
  async destroy(): Promise<void> {
    this.disposed = true;
    this.lifetime.abort();
    for (const worker of this.workers.values()) worker.turn?.controller.abort();
    await Promise.all([...this.connections].map(client => client.close()));
    this.workers.clear(); this.connections.clear();
  }
}
