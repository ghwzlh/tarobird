import { spawnEngine } from "../runtime/engine-process.js";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree } from "./process-tree.js";
import { resolveCursorLaunchCommand } from "../runtime/cursor-executable.js";

export type AcpRecord = Record<string, any>;
export type CursorSpawn = typeof spawnEngine;
const MAX_FRAME = 8 * 1024 * 1024;

/** One authenticated stdio connection. Never retries a request or a model turn. */
export class CursorAcpClient {
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
  private nextId = 0;
  private pending = new Map<number, { resolve(value: AcpRecord): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> }>();
  private failure?: Error;
  private closePromise?: Promise<void>;
  onRequest: (method: string, params: AcpRecord) => Promise<unknown> = async () => { throw new Error("Unsupported Cursor client request"); };
  onNotification: (method: string, params: AcpRecord) => void = () => {};

  constructor(command: string, env: NodeJS.ProcessEnv, cwd: string, spawn: CursorSpawn = spawnEngine, model?: string) {
    if (spawn === spawnEngine) {
      const resolved = resolveCursorLaunchCommand(command, env);
      if (!resolved) throw new Error("Cursor Agent not found. Configure an absolute CURSOR_EXECUTABLE path.");
      command = resolved;
    }
    this.child = spawn(command, [...(model ? ["--model", model] : []), "acp"], { env, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    this.exited = new Promise(resolve => {
      this.child.once("close", () => { this.fail(new Error("Cursor ACP process exited")); resolve(); });
      this.child.once("error", error => { this.fail(error); resolve(); });
    });
    this.child.stdin?.on("error", error => this.fail(error));
    this.child.stdout?.on("error", error => this.fail(error));
    this.child.stdout?.once("end", () => { this.fail(new Error("Cursor ACP output closed")); void this.close(); });
    // Drain stderr without exposing private paths, credentials or conversations.
    this.child.stderr?.on("data", () => {});
    this.child.stdout?.on("data", (bytes: Buffer) => {
      if (this.failure) return;
      buffer += decoder.write(bytes);
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (Buffer.byteLength(line) > MAX_FRAME) { this.fail(new Error("Cursor ACP frame is too large")); void this.close(); return; }
        if (!line.trim()) continue;
        try { this.receive(JSON.parse(line)); }
        catch { this.fail(new Error("Cursor ACP emitted invalid JSON")); void this.close(); return; }
      }
      if (Buffer.byteLength(buffer) > MAX_FRAME) { this.fail(new Error("Cursor ACP frame is too large")); void this.close(); }
    });
  }
  get alive(): boolean { return !this.failure && !this.closePromise; }
  private write(message: unknown): void {
    if (this.failure || !this.child.stdin?.writable) throw this.failure ?? new Error("Cursor ACP stdin is closed");
    const frame = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(frame) > MAX_FRAME) throw new Error("Cursor ACP frame is too large");
    this.child.stdin.write(frame, error => { if (error) this.fail(error); });
  }
  request(method: string, params: AcpRecord, timeoutMs = 30_000): Promise<AcpRecord> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        const error = new Error(`Cursor ACP ${method} timed out; request outcome is unknown`);
        this.fail(error); void this.close();
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ jsonrpc: "2.0", id, method, params }); } catch (error) { this.fail(error as Error); }
    });
  }
  notify(method: string, params: AcpRecord): void { this.write({ jsonrpc: "2.0", method, params }); }
  private receive(message: AcpRecord): void {
    if (!message || message.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC frame");
    if (typeof message.method === "string") {
      if (message.id === undefined) { this.onNotification(message.method, message.params ?? {}); return; }
      void Promise.resolve().then(() => this.onRequest(message.method, message.params ?? {})).then(
        result => { if (this.alive) this.write({ jsonrpc: "2.0", id: message.id, result }); },
        () => { if (this.alive) this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unsupported or invalid client request" } }); },
      ).catch(() => undefined);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id); clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(`Cursor ACP request failed: ${message.error.message ?? message.error.code}`));
    else if (message.result && typeof message.result === "object" && !Array.isArray(message.result)) pending.resolve(message.result);
    else pending.reject(new Error("Cursor ACP returned an invalid result"));
  }
  private fail(error: Error): void {
    this.failure ??= error;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(this.failure); }
    this.pending.clear();
  }
  close(): Promise<void> {
    return this.closePromise ??= (async () => {
      this.fail(new Error("Cursor ACP connection closed"));
      if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) await killProcessTree(this.child.pid, { graceMs: 500 });
      this.child.stdin?.end();
      await this.exited;
    })();
  }
}
