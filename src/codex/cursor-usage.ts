import type { AdapterUsage, EngineContextUsage } from "./adapter.js";
import type { AcpRecord } from "./cursor-acp-client.js";

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** ACP usage_update is context pressure + cumulative money, never token billing. */
export class CursorUsage {
  context?: EngineContextUsage;
  private cost?: number;
  private baseline?: number;
  constructor(fresh: boolean) { if (fresh) this.baseline = 0; }
  update(update: AcpRecord, loading: boolean): void {
    if (count(update.used) && count(update.size) && update.size > 0) this.context = { pressureTokens: update.used, contextWindow: update.size };
    if (update.cost?.currency === "USD" && amount(update.cost.amount)) {
      if (this.cost !== undefined && update.cost.amount < this.cost) this.baseline = undefined;
      this.cost = update.cost.amount;
      // A resumed session's first reading without a history baseline cannot be charged to this turn.
      if (loading) this.baseline = this.cost;
    } else if (update.cost !== undefined && update.cost !== null) {
      this.cost = undefined; this.baseline = undefined;
    }
  }
  /** PromptResponse.usage describes this prompt turn. Child totals are not added again. */
  result(response: AcpRecord): AdapterUsage | undefined {
    const usage = response.usage;
    if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return undefined;
    const cachedTokens = count(usage.cachedReadTokens) ? usage.cachedReadTokens : undefined;
    const costUsd = this.cost !== undefined && this.baseline !== undefined && this.cost >= this.baseline ? this.cost - this.baseline : undefined;
    return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, ...(cachedTokens !== undefined ? { cachedTokens } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
  }
}
