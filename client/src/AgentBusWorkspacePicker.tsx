import { useState } from "react";
import type { AgentBusConfig } from "../../src/client-protocol/agent-bus.js";
import type { HubConnection } from "./connection.js";
import { WorkspaceAddForm, useSavedWorkspaces } from "./WorkspacePicker.js";
import { t } from "./i18n.js";

export function AgentBusWorkspacePicker({ connection, value, change, disabled, label, inherit }: {
  connection: HubConnection; value: AgentBusConfig["executionWorkspace"]; change: (value: AgentBusConfig["executionWorkspace"]) => void;
  disabled: boolean; label: string; inherit?: boolean;
}) {
  const saved = useSavedWorkspaces(connection, !disabled), [adding, setAdding] = useState(false);
  const selected = value?.mode === "project" ? value.path : value ? "bot-defaults" : "inherit";
  return <div className="agent-bus-workspace-picker">
    <label><span>{label}</span><select aria-label={label} disabled={disabled} value={selected} onChange={event => {
      const path = event.target.value;
      change(path === "inherit" ? undefined : path === "bot-defaults" ? { mode: "bot-defaults" } : { mode: "project", path });
    }}>
      <option value="inherit">{inherit ? t("使用小组默认工作区") : t("沿用现有执行方式")}</option>
      <option value="bot-defaults">{t("各 Bot 默认目录")}</option>
      {value?.mode === "project" && !saved.items.some(item => item.path === value.path) && <option value={value.path}>{value.path}</option>}
      {saved.items.map(item => <option key={item.id} value={item.path} disabled={item.exists === false}>{item.name} · {item.path}</option>)}
    </select></label>
    {value?.mode === "project" && <small className="agent-bus-workspace-path">{value.path}</small>}
    <small>{t("目录属于当前主机；仅用于本次协作，不修改 Bot 默认目录。")}</small>
    <button type="button" disabled={disabled} onClick={() => setAdding(!adding)}>{adding ? t("收起") : t("添加文件夹")}</button>
    {adding && <WorkspaceAddForm connection={connection} disabled={disabled} onAdded={async item => { await saved.reload(); change({ mode: "project", path: item.path }); setAdding(false); }} onCancel={() => setAdding(false)}/>}
    {saved.error && <p role="status">{saved.error}</p>}
  </div>;
}
