import "./declareTestRuntime.mts"
import fs from "node:fs/promises"
import { appendWorkspaceConversationMessages } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { searchWorkspaceConversationMessages } from "./workspaceConversationSearch.ts"
const [action, workspaceId, conversationId, id] = process.argv.slice(2)
if (action === "put") {
  await appendWorkspaceConversationMessages({
    workspaceId,
    conversationId,
    messages: [
      {
        id,
        conversationId,
        role: "user",
        title: "Prompt",
        body: `concurrentmarker ${id}`,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  })
  console.log(JSON.stringify({ ok: true }))
} else {
  const original = fs.readFile,
    reads: string[] = []
  fs.readFile = (async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]).includes("conversation-messages")) reads.push(String(args[0]))
    return original(...args)
  }) as typeof fs.readFile
  const page = await searchWorkspaceConversationMessages({ workspaceId, query: "concurrentmarker" })
  console.log(JSON.stringify({ page, reads }))
}
