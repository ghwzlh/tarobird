import { cursorCommand } from "./cursor-command.js";
import { resolveCursorExecutable } from "./cursor-executable.js";
import type { ModelCatalogRead } from "./model-catalog.js";

/** Cursor owns model IDs and availability; never copy another engine's list. */
export function parseCursorModels(output: string): ModelCatalogRead {
  const clean = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const choices: ModelCatalogRead["choices"] = [{ id: "", efforts: [""] }];
  for (const line of clean.split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127})\s+-\s+(.+?)(?:\s+\((?:current|default)\))*$/);
    if (!match || choices.some(choice => choice.id === match[1])) continue;
    choices.push({ id: match[1]!, label: match[2]!.trim().slice(0, 128), efforts: [""] });
  }
  return { choices, status: choices.length > 1 ? "ready" : "unavailable", answered: choices.length > 1 };
}

export async function discoverCursorModels(env: NodeJS.ProcessEnv, cwd?: string): Promise<ModelCatalogRead> {
  const unavailable: ModelCatalogRead = { choices: [{ id: "", efforts: [""] }], status: "unavailable", answered: false };
  if (env.TAROBOT_MODEL_DISCOVERY === "0") return unavailable;
  try { return parseCursorModels(await cursorCommand(resolveCursorExecutable(env), ["--list-models"], env, cwd)); }
  catch { return unavailable; }
}
