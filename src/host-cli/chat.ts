import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { idSchema } from "../client-protocol/index.js";
import type { LocalHostClient } from "./client.js";

/** Owner messages and card answers share App authorization and Gateway flow. */
export async function runChatCommand(client: Pick<LocalHostClient, "submitOwnerOperation">, command: string | undefined, conversationId: string | undefined, options: { text?: string; textFile?: string; message?: string; action?: string; from?: string; requestId?: string }, receipt?: (id: string) => void) {
  const conversation = idSchema.parse(conversationId);
  const requestId = idSchema.parse(options.requestId ?? randomUUID());
  if (command === "send") {
    if (options.message !== undefined || options.action !== undefined || options.from !== undefined || (options.text === undefined) === (options.textFile === undefined)) throw new Error("chat send 需要且仅接受 --text TEXT 或 --text-file FILE。");
    const text = options.text ?? await readFile(options.textFile!, "utf8");
    receipt?.(requestId);
    const result = await client.submitOwnerOperation({ v: 1, type: "message.send", conversationId: conversation, clientMsgId: requestId, text, attachments: [] });
    return { requestId, ...result };
  }
  if (command === "answer") {
    if (!options.message || !options.action || options.text !== undefined || options.textFile !== undefined) throw new Error("chat answer 需要 --message MESSAGE --action ACTION；表单答案使用 --from VALUES.json。");
    const values = options.from ? JSON.parse(await readFile(options.from, "utf8")) : {};
    receipt?.(requestId);
    const result = await client.submitOwnerOperation({ v: 1, type: "interaction.submit", conversationId: conversation, messageId: options.message, actionId: options.action, values, clientActionId: requestId });
    return { requestId, ...result };
  }
  throw new Error("用法：tarobot chat send|answer CONVERSATION。用 messages list 查看回复与卡片；chat send --text /stop 停止当前任务。");
}
