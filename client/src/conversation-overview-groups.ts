import type { AgentState } from "./agent-state.js";
import { buildConversationRows, navigationItems, type InboxHost, type InboxRow } from "./conversation-inbox.js";

export type OverviewGroup = "working" | "done" | "idle";
export const OVERVIEW_GROUPS: readonly OverviewGroup[] = ["working", "done", "idle"];

/** A question or approval waits inside a running turn, so it stays with 工作中 and only changes the corner mark. */
export function overviewGroup(state: AgentState): OverviewGroup {
  return state === "working" || state === "ask" ? "working" : state === "done" || state === "failed" ? "done" : "idle";
}

/** The rows the sidebar lists for this Host (hidden disconnected Bots stay hidden), split by state. Inside a group the
 * order is the time the conversation entered that state, newest first, so ordinary messages do not reshuffle tiles. */
export function overviewGroups(host: InboxHost, showDisconnectedBots: boolean): Record<OverviewGroup, InboxRow[]> {
  const listed = navigationItems(host, showDisconnectedBots).conversations;
  const rows = buildConversationRows([{ ...host, conversations: listed, pins: [], globalPins: [] }]);
  const groups: Record<OverviewGroup, InboxRow[]> = { working: [], done: [], idle: [] };
  for (const row of rows) groups[overviewGroup(row.agent.state)].push(row);
  const since = (row: InboxRow) => row.agent.state === "idle" ? row.sortAt : row.agent.at;
  for (const key of OVERVIEW_GROUPS) groups[key].sort((a, b) => since(b) - since(a) || a.key.localeCompare(b.key));
  return groups;
}
