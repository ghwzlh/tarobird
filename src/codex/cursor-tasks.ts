import { randomUUID } from "node:crypto";
import type { EngineStreamEvent, EngineTask, EngineTaskSnapshot, ScopedEngineEvent } from "./adapter.js";
import type { RunScope } from "../client-protocol/run.js";
import type { AcpRecord } from "./cursor-acp-client.js";

type Child = { sessionId: string; scope: RunScope; task: EngineTask; cancel: boolean };
const terminal = (status: EngineTask["status"]) => status === "done" || status === "error" || status === "stopped";
const text = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit) : undefined;

/** One connection's live child associations. Native IDs never become control handles. */
export class CursorTasks {
  private children = new Map<string, Child>();
  private listeners = new Set<() => void>();
  private closed = false;
  constructor(private root: string, private emit: (event: EngineStreamEvent) => void, readonly supported: boolean) {}

  owns(sessionId: string): boolean { return sessionId === this.root || this.children.has(sessionId); }
  child(sessionId: string): Child | undefined { return this.children.get(sessionId); }
  snapshot(): EngineTaskSnapshot {
    return { supported: this.supported || this.children.size > 0, foregroundStopScope: "all", tasks: [...this.children.values()].map(child => ({ ...child.task })) };
  }
  target(id: string): Child | undefined {
    return [...this.children.values()].find(child => child.task.id === id && child.cancel && !this.closed && child.task.status === "running");
  }
  private changed(): void { for (const notify of this.listeners) notify(); }
  async waitForTerminal(child: Child, timeoutMs: number): Promise<boolean> {
    if (terminal(child.task.status)) return true;
    return new Promise(resolve => {
      const finish = (value: boolean) => { clearTimeout(timer); this.listeners.delete(notify); resolve(value); };
      const notify = () => { if (terminal(child.task.status) || this.closed) finish(terminal(child.task.status)); };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.listeners.add(notify); notify();
    });
  }
  /** Loading history never calls this method: replayed children have no live authority. */
  update(parent: string, update: AcpRecord): boolean {
    if (this.closed || !this.owns(parent)) return false;
    const kind = update.sessionUpdate;
    if (kind !== "subagent_spawned" && kind !== "subagent_update" && kind !== "subagent_state_update") return false;
    const sessionId = kind === "subagent_update" ? update.sessionId : update.subagentSessionId;
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 512 || sessionId === this.root) return true;
    let child = this.children.get(sessionId);
    const parentChild = this.children.get(parent);
    if (child && child.scope.parentId !== parentChild?.scope.id) return true;
    if (!child) {
      if (kind === "subagent_state_update" || this.children.size >= 128) return true;
      const id = randomUUID(), label = text(update.name ?? update.title ?? update.task ?? update.description, 500) || "Cursor subagent";
      const parentCallId = text(update._meta?.cursor?.toolCallId, 512);
      const scope: RunScope = { id, kind: "subagent", label, ...(parentChild ? { parentId: parentChild.scope.id } : {}), ...(parentCallId ? { parentCallId } : {}) };
      const now = Date.now();
      child = { sessionId, scope, cancel: false, task: { id, label, kind: "subagent", mode: "background", status: "running", canStop: false, startedAt: now, updatedAt: now, owner: "bound", ...(parentChild ? { parentId: parentChild.task.id } : {}) } };
      this.children.set(sessionId, child);
      this.emit({ type: "background_task_started", taskId: id, sessionId: this.root, description: label, origin: "bound" });
    }
    if (Object.hasOwn(update, "capabilities")) child.cancel = !!update.capabilities?.cancel && typeof update.capabilities.cancel === "object";
    const label = text(update.name ?? update.title, 500);
    if (label) { child.task.label = label; child.scope.label = label; }
    const model = text(update._meta?.cursor?.model, 160);
    if (model) child.task.model = model;
    if (Object.hasOwn(update, "state")) {
      const state = typeof update.state === "string" ? update.state : update.state?.state;
      const stopped = update.state?.stopReason?.stopReason ?? update.state?.stopReason;
      const status: EngineTask["status"] = state === "completed" || state === "idle" && stopped === "end_turn" ? "done"
        : state === "failed" ? "error" : state === "cancelled" || state === "idle" && stopped === "cancelled" ? "stopped"
        : state === "running" || state === "requires_action" ? "running" : "unknown";
      this.setStatus(child, status);
    }
    child.task.canStop = child.cancel && child.task.status === "running";
    child.task.updatedAt = Date.now(); this.changed();
    return true;
  }
  emitChild(sessionId: string, event: ScopedEngineEvent): void {
    const child = this.children.get(sessionId);
    if (!child || this.closed) return;
    if (event.type === "assistant_text" || event.type === "thinking") {
      child.task.progress = event.text.slice(-2000); child.task.updatedAt = Date.now();
    }
    this.emit({ type: "scoped", scope: child.scope, origin: "bound", taskId: child.task.id, event });
  }
  private setStatus(child: Child, status: EngineTask["status"]): void {
    if (child.task.status === status) return;
    if (terminal(child.task.status) && !terminal(status)) {
      this.emit({ type: "background_task_started", taskId: child.task.id, sessionId: this.root, description: child.task.label, origin: "bound" });
    }
    child.task.status = status;
    if (terminal(status)) {
      this.emitChild(child.sessionId, { type: "scope_status", status });
      this.emit({ type: "background_task_finished", taskId: child.task.id, sessionId: this.root, status, origin: "bound" });
    }
  }
  close(): void {
    if (this.closed) return;
    for (const child of this.children.values()) {
      // A process exit is not evidence of successful completion or native cancellation.
      if (!terminal(child.task.status)) {
        this.setStatus(child, "unknown"); this.emitChild(child.sessionId, { type: "scope_status", status: "unknown" });
        this.emit({ type: "background_task_finished", taskId: child.task.id, sessionId: this.root, status: "unknown", origin: "bound" });
      }
      child.task.canStop = false;
    }
    this.closed = true; this.changed();
  }
}
