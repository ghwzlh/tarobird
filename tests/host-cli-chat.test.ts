import { expect, it, vi } from "vitest";
import { runChatCommand } from "../src/host-cli/chat.js";
import { runHostCli } from "../src/host-cli/cli.js";

it("routes owner chat arguments to the enrolled shared client", async () => {
  // Isolate only platform admission/bootstrap; actual authentication and all
  // message/card operations are exercised by cursor-host.test.ts.
  const paths = await import("../src/host-cli/paths.js"), setup = await import("../src/host-cli/setup.js"), management = await import("../src/host-cli/management.js");
  const resolve = vi.spyOn(paths, "resolveHostDirectory").mockResolvedValue("fixture");
  const initialized = vi.spyOn(setup, "requireInitialized").mockResolvedValue(undefined);
  const submitOwnerOperation = vi.fn(async () => ({ type: "message.ack", clientMsgId: "request", messageId: "message" }));
  const connect = vi.spyOn(management, "withHostManagement").mockImplementation(async (_directory, work) => work({ client: { submitOwnerOperation } } as never));
  const log = vi.spyOn(console, "log").mockImplementation(() => {}), error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await runHostCli(["chat", "send", "conversation", "--text", "/stop", "--request-id", "request", "--json"]);
    expect(submitOwnerOperation).toHaveBeenCalledWith({ v: 1, type: "message.send", conversationId: "conversation", clientMsgId: "request", text: "/stop", attachments: [] });
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({ requestId: "request", messageId: "message" });
  } finally { resolve.mockRestore(); initialized.mockRestore(); connect.mockRestore(); log.mockRestore(); error.mockRestore(); }
});

it("rejects ambiguous tasks and incomplete card answers before sending", async () => {
  const submitOwnerOperation = vi.fn();
  await expect(runChatCommand({ submitOwnerOperation }, "send", "conversation", { text: "one", textFile: "two" })).rejects.toThrow();
  await expect(runChatCommand({ submitOwnerOperation }, "answer", "conversation", { message: "message" })).rejects.toThrow();
  expect(submitOwnerOperation).not.toHaveBeenCalled();
});
