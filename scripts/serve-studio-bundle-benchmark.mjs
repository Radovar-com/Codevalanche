/**
 * Probe server for the Studio bundle budget. It serves the shipped static export
 * (desktop/studio-static/out) exactly as its manifest lists it: same documents,
 * same content security policy, nothing outside the manifest. It is not the Rust
 * engine: the few reads the window needs to open are answered here, in the shapes
 * checked by lib/generated/contracts, and every other read gets the refusal of an
 * unknown route.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { STATIC_STUDIO_MANIFEST_FILE } from './astra129/verify-static-studio-export.mjs'

const workspaceId = 'bundle-benchmark'
const conversationId = 'cwc_bundle-benchmark'
export const studioBundleRoute = `/studio?workspaceId=${workspaceId}&conversationId=${conversationId}`

/** The same 400 messages the budget was approved on. */
function longConversation(length = 400) {
  const start = Date.now() - 400_000
  return Array.from({ length }, (_, i) => ({ id: `bundle-message-${i}`, kind: i % 2 ? 'agent' : 'user',
    title: i % 2 ? 'Assistant' : 'You', status: 'neutral',
    relatedId: null, changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [],
    body: i % 2 ? `## Answer ${i}\n\n` + ('A detailed response with **formatting**, a [link](https://example.test), and explanatory text. '.repeat(30)) + '\n\n```typescript\nconst answer = 42\n```'
      : `Question ${i}: explain the implementation and its constraints.`,
    createdAt: new Date(start + i * 1000).toISOString() }))
}

function answers(revision, fingerprint) {
  const now = new Date().toISOString()
  const messages = longConversation()
  const workspace = { id: workspaceId, tenantId: 'local-dev', ownerId: 'local-user', name: 'Bundle benchmark', slug: 'bundle-benchmark',
    templateId: 'general_code_project', fidelityMode: 'prototype', rootDir: '/bundle-benchmark', brief: '', createdAt: now, updatedAt: now }
  const conversation = { id: conversationId, workspaceId, title: 'Long conversation benchmark', titleSource: 'user', pinned: false,
    archived: false, createdAt: now, updatedAt: now, lastRunId: null, lastActivityId: null, lastActivityOrder: null, readAt: now, modelId: null }
  // Keyed by the path below /api/.
  const project = `codevalanche/workspaces/${workspaceId}`
  return {
    'codevalanche/auth/session': () => ({ ok: true, session: { tenantId: 'local-dev', userId: 'local-user', displayName: 'Bundle benchmark',
      email: 'bundle@example.test', avatarUrl: null, authProvider: 'local-dev', identitySource: 'local-dev', entitlementsSource: 'local-dev',
      sourceVersion: null, globalRoles: [], projectRoles: {}, apps: [], requestId: 'studio-bundle', identityAdapter: 'desktop-cookie', enterpriseRequired: false } }),
    'codevalanche-desktop/agent/message-contract': () => ({ headers: { 'x-codevalanche-message-contract': `${revision}.bundle-benchmark`,
      'x-codevalanche-message-contract-fingerprint': fingerprint } }),
    'codevalanche/workspaces': () => ({ ok: true, workspaces: [workspace] }),
    [project]: () => ({ ok: true, workspace, studioModelPreference: null }),
    [`${project}/conversations`]: () => ({ ok: true, workspaceId, conversations: [conversation] }),
    [`${project}/studio-ui-state`]: () => ({ ok: true, composerDrafts: {} }),
    [`${project}/conversation`]: query => {
      const limit = Math.min(Math.max(Number(query.get('limit')) || 80, 1), messages.length)
      const entries = messages.slice(-limit)
      return { ok: true, workspaceId, revision: 'bundle-benchmark', slice: { selectedConversationId: conversationId, selectedConversationArchived: false,
        conversationReport: { workspaceId, workspaceName: workspace.name, templateId: workspace.templateId, readinessStatus: 'warn', entries,
          entryTotal: messages.length, entryLimit: null, entriesTruncated: false, promptPresets: [], generatedAt: now },
        agentLoopHistory: [], startProvenance: null },
      page: { total: messages.length, returned: entries.length, olderRemaining: messages.length - entries.length, limit,
        oldestEntryId: entries[0].id, oldestEntryCreatedAt: entries[0].createdAt } }
    },
  }
}

export async function serveStudioBundle(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, STATIC_STUDIO_MANIFEST_FILE), 'utf8'))
  const replies = answers(manifest.messageContractRevision, manifest.messageContractFingerprint)
  const unanswered = new Set()
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const file = manifest.documents[url.pathname] ?? manifest.assets[url.pathname]
    if (file && request.method === 'GET') {
      response.writeHead(file.status ?? 200, { 'content-type': file.contentType ?? 'text/html; charset=utf-8',
        ...(file.contentSecurityPolicy ? { 'content-security-policy': file.contentSecurityPolicy } : {}) })
      return void response.end(fs.readFileSync(path.join(root, file.file)))
    }
    const reply = request.method === 'GET' ? replies[url.pathname.replace(/^\/api\//u, '')]?.(url.searchParams) : undefined
    if (reply?.headers) return void response.writeHead(204, reply.headers).end()
    if (!reply) unanswered.add(`${request.method} ${url.pathname}`)
    response.writeHead(reply ? 200 : 404, { 'content-type': 'application/json' })
    response.end(JSON.stringify(reply ?? { ok: false, error: 'native_route_not_found' }))
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { origin: `http://127.0.0.1:${server.address().port}`, unanswered,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }) }
}
