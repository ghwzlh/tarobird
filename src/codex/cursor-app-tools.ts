import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AppPlatformTools } from "./adapter.js";
import type { AcpRecord } from "./cursor-acp-client.js";

const MAX_BODY = 1024 * 1024;
type Evidence = { name: string; arguments: unknown; started: boolean; terminal: boolean; controller: AbortController; result?: Promise<unknown> };
function canonical(value: unknown, depth = 0): string {
  if (depth > 30) throw new Error("Tool arguments too deep");
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1)).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as AcpRecord)[key], depth + 1)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** Ephemeral streamable-HTTP MCP, scoped to a single native foreground turn.
 * ACP in_progress + complete rawInput authorizes an exact call, not an MCP caller's claims.
 * Child sessions, partial arguments and replayed history never create evidence.
 */
export class CursorAppTools {
  readonly name = `tarobird_app_${randomBytes(8).toString("hex")}`;
  private secret = randomBytes(32).toString("hex");
  private server?: Server;
  private evidence = new Map<string, Evidence>();
  private changed = new Set<() => void>();
  private controller = new AbortController();
  private sessionId?: string;
  private closed = false;
  private closePromise?: Promise<void>;
  private childFence = false;
  private requests = new Map<string, AbortController>();
  private pending = 0;
  private initialized = false;
  private readyResolve!: () => void;
  readonly ready = new Promise<void>(resolve => { this.readyResolve = resolve; });
  get available(): boolean { return this.initialized && !this.closed; }
  constructor(readonly tools: AppPlatformTools, signal: AbortSignal) {
    signal.addEventListener("abort", () => { void this.close(); }, { once: true, signal: this.controller.signal });
    if (signal.aborted) this.controller.abort();
  }
  async start(): Promise<AcpRecord> {
    if (this.controller.signal.aborted) throw new Error("App tools cancelled");
    this.server = createServer((request, response) => {
      const reply = (status: number, body?: unknown) => {
        if (response.destroyed) return;
        response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        response.end(body === undefined ? undefined : JSON.stringify(body));
      };
      const supplied = Buffer.from(request.headers.authorization ?? ""), expected = Buffer.from(`Bearer ${this.secret}`);
      if (this.closed || supplied.length !== expected.length || !timingSafeEqual(supplied, expected) || request.headers.origin || request.url !== "/mcp") { request.resume(); reply(403); return; }
      if (request.method !== "POST") { request.resume(); reply(405); return; }
      if (this.pending >= 32) { request.resume(); reply(429); return; }
      this.pending++;
      void this.handle(request).then(result => reply(result === undefined ? 202 : 200, result), () => reply(400)).finally(() => { this.pending--; });
    });
    this.server.requestTimeout = 30_000;
    this.server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => { this.server!.once("error", reject); this.server!.listen(0, "127.0.0.1", resolve); });
    return { type: "http", name: this.name, url: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${this.secret}` }] };
  }
  bind(sessionId: string): void { this.sessionId = sessionId; }
  ownsCall(id: unknown): boolean {
    const call = typeof id === "string" ? this.evidence.get(id) : undefined;
    return !this.closed && !this.childFence && !!call && !call.terminal;
  }
  fenceChildren(): void {
    // Cursor shares the injected MCP lease with children and supplies no caller
    // session on HTTP. Once children exist, a root frame cannot prove which
    // native caller sent an identical HTTP request. Revoke for the whole turn.
    this.childFence = true;
    for (const call of this.evidence.values()) call.controller.abort();
    for (const notify of this.changed) notify();
  }
  observe(update: AcpRecord): void {
    const id = update.toolCallId;
    if (this.closed || this.childFence || typeof id !== "string" || !id || id.length > 512) return;
    const raw = update.rawInput;
    if (raw?.providerIdentifier === this.name && typeof raw.toolName === "string" && this.tools.definitions.some(tool => tool.name === raw.toolName)) {
      const old = this.evidence.get(id);
      if (!old && this.evidence.size >= 128) return;
      // A started call's arguments are immutable. A changed frame revokes it.
      if (old?.started && (old.name !== raw.toolName || canonical(old.arguments) !== canonical(raw.args ?? {}))) { old.terminal = true; old.controller.abort(); }
      else if (!old?.started && !old?.terminal) this.evidence.set(id, { name: raw.toolName, arguments: raw.args ?? {}, started: false, terminal: false, controller: new AbortController() });
    }
    const call = this.evidence.get(id);
    if (call) {
      if (update.status === "in_progress") call.started = true;
      if (update.status === "completed" || update.status === "failed") { call.terminal = true; call.controller.abort(); }
    }
    for (const notify of this.changed) notify();
  }
  private async handle(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of request) { bytes += chunk.length; if (bytes > MAX_BODY) throw new Error("MCP body too large"); chunks.push(chunk); }
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") throw new Error("Invalid MCP request");
    if (message.id === undefined) {
      if (message.method === "notifications/cancelled") this.requests.get(JSON.stringify(message.params?.requestId))?.abort();
      return undefined;
    }
    const envelope = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") {
      // Native Cursor connects at session setup but lists tools lazily during
      // the prompt. Waiting for tools/list before prompting would deadlock.
      this.initialized = true; this.readyResolve();
      return envelope({ protocolVersion: message.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "tarobird_app", version: "1" } });
    }
    if (message.method === "ping") return envelope({});
    if (message.method === "tools/list") return envelope({ tools: this.tools.definitions });
    if (message.method !== "tools/call") return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unsupported MCP method" } };
    const failed = () => envelope({ isError: true, content: [{ type: "text", text: this.childFence
      ? "App tools were revoked after a subagent shared this turn's MCP connection. Use a new foreground turn for App delivery; do not repeat this action here."
      : "App tool has no matching active foreground call or was cancelled." }] });
    const controller = new AbortController(), requestKey = JSON.stringify(message.id);
    this.requests.set(requestKey, controller);
    try {
      const name = message.params?.name, args = message.params?.arguments ?? {};
      const key = canonical(args);
      // This transport has no trusted native call ID. Ambiguous identical concurrent
      // calls must fail closed instead of attributing an action to the wrong call.
      const find = () => {
        const matches = [...this.evidence].filter(([, call]) => call.started && !call.terminal && call.name === name && canonical(call.arguments) === key);
        return matches.length === 1 ? matches[0] : undefined;
      };
      let match = find();
      if (!match && !this.closed) {
        // MCP dispatch and stdout are independent channels. Wait for the start frame, never grant on a partial frame.
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); this.changed.delete(notify); controller.signal.removeEventListener("abort", done); resolve(); };
          const notify = () => { if (find() || this.closed || this.childFence) done(); };
          const timer = setTimeout(done, 2_000); this.changed.add(notify); controller.signal.addEventListener("abort", done, { once: true }); notify();
        });
        match = find();
      }
      if (!match || !this.sessionId || this.closed || this.childFence || controller.signal.aborted || this.controller.signal.aborted) return failed();
      const [callId, call] = match;
      call.result ??= Promise.resolve().then(() => this.tools.call({ name, arguments: args, callId, sessionId: this.sessionId!, abortSignal: AbortSignal.any([this.controller.signal, call.controller.signal, controller.signal]) })).then(
        result => ({ isError: !!result.isError, content: [{ type: "text", text: result.text }] }),
        () => ({ isError: true, content: [{ type: "text", text: "App tool failed; do not automatically repeat an uncertain action." }] }),
      );
      return envelope(await call.result);
    } finally { if (this.requests.get(requestKey) === controller) this.requests.delete(requestKey); }
  }
  close(): Promise<void> { return this.closePromise ??= this.shutdown(); }
  private async shutdown(): Promise<void> {
    this.closed = true; this.controller.abort();
    this.readyResolve();
    for (const notify of this.changed) notify();
    this.evidence.clear();
    this.requests.clear();
    const server = this.server;
    if (server) { const stopped = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections(); await stopped; }
  }
}
