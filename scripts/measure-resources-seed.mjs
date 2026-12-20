/**
 * Seeds the throwaway profile `measure-resources.mjs` launches: projects
 * holding `conversations` conversations in total (default 2 000, so the
 * sidebar carries the owner's long-history shape), the newest few with a
 * real message history. Filler text only, nothing personal.
 *
 *   NODE_ENV=test CODEVALANCHE_WORKSPACE_ROOT=… CODEVALANCHE_DESKTOP_USER_DATA_DIR=… \
 *   node --experimental-strip-types --experimental-specifier-resolution=node \
 *     scripts/measure-resources-seed.mjs <out.json> [conversations]
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"

process.env.NODE_ENV ??= "test"
assert.ok(process.env.CODEVALANCHE_WORKSPACE_ROOT && process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, "seed only into a throwaway profile")

const { createCodevalancheWorkspace } = await import("../lib/codevalanche/workspace/workspaceStore.ts")
const { createWorkspaceConversation } = await import("../lib/codevalanche/workspace/workspaceConversations.ts")
const { appendWorkspaceConversationMessages } = await import("../lib/codevalanche/workspace/workspaceConversationMessages.ts")

const [output, countArg = "2000"] = process.argv.slice(2)
assert.ok(output, "usage: measure-resources-seed.mjs <out.json> [conversations]")
const total = Number.parseInt(countArg, 10)
const projectCount = 4
const withHistory = 12
const seeded = { projects: [], conversations: 0, messages: 0 }
const started = performance.now()

for (let p = 0; p < projectCount; p++) {
  const workspace = await createCodevalancheWorkspace({ name: `Measured project ${p + 1}`, templateId: "general_code_project" })
  const project = { id: workspace.id, conversationIds: [] }
  seeded.projects.push(project)
  const share = Math.floor(total / projectCount) + (p < total % projectCount ? 1 : 0)
  for (let c = 0; c < share; c++) {
    const conversation = await createWorkspaceConversation({ workspaceId: workspace.id, title: `Measured conversation ${p + 1}.${c + 1}` })
    project.conversationIds.push(conversation.id)
    seeded.conversations++
  }
  for (const conversationId of project.conversationIds.slice(-withHistory / projectCount)) {
    const messages = Array.from({ length: 60 }, (_, i) => ({
      id: `measure-${conversationId}-${i}`, conversationId,
      role: i % 2 ? "assistant" : "user", title: i % 2 ? "Assistant" : "You",
      body: i % 2
        ? `## Answer ${i}\n\n` + "A detailed response with **formatting**, a [link](https://example.test), and explanatory text. ".repeat(20) + "\n\n```typescript\nconst answer = 42\n```"
        : `Question ${i}: explain the implementation and its constraints.`,
      createdAt: new Date(Date.now() - 600_000 + i * 1000).toISOString(), modelId: "",
    }))
    await appendWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId, messages })
    seeded.messages += messages.length
  }
}

seeded.seedMs = Math.round(performance.now() - started)
await fs.writeFile(output, JSON.stringify(seeded))
