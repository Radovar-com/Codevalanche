import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createCodevalancheWorkspace } from '../lib/codevalanche/workspace/workspaceStore.ts'
import { createWorkspaceConversation } from '../lib/codevalanche/workspace/workspaceConversations.ts'
import { appendWorkspaceConversationMessages } from '../lib/codevalanche/workspace/workspaceConversationMessages.ts'

assert.equal(process.env.NODE_ENV, 'test')
assert.ok(process.env.CODEVALANCHE_WORKSPACE_ROOT && process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
const workspace = await createCodevalancheWorkspace({ name: 'Bundle benchmark', templateId: 'general_code_project' })
const conversation = await createWorkspaceConversation({ workspaceId: workspace.id, title: 'Long conversation benchmark' })
const messages = Array.from({ length: 400 }, (_, i) => ({ id: `bundle-message-${i}`, conversationId: conversation.id,
  role: i % 2 ? 'assistant' : 'user', title: i % 2 ? 'Assistant' : 'You',
  body: i % 2 ? `## Answer ${i}\n\n` + ('A detailed response with **formatting**, a [link](https://example.test), and explanatory text. '.repeat(30)) + '\n\n```typescript\nconst answer = 42\n```'
    : `Question ${i}: explain the implementation and its constraints.`,
  createdAt: new Date(Date.now() - 400000 + i * 1000).toISOString(), modelId: '' }))
await appendWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: conversation.id, messages })
await fs.writeFile(process.argv[2], JSON.stringify({ id: workspace.id, rootDir: workspace.rootDir, conversationId: conversation.id }))
