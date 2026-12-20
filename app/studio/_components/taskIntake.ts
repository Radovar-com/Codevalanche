import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from '../../../lib/client-runtime/codevalancheRouteRequest.ts'
import { codevalancheRoutePath } from '../../../lib/generated/contracts/workspace-routes/index.ts'
import { isPermanentlyDeletedConversation } from './boot/codevalancheStudioReadRecovery.ts'
import { parseGithubTaskInput, readGithubTaskContext, type GithubTaskTarget } from '../../../lib/codevalanche/workspace/git/githubTaskInput.ts'
import type { GithubTaskImport } from '../../../lib/codevalanche/workspace/git/githubTask.ts'
import type { GithubTaskDraftSubject } from './githubTaskDraftStorage.ts'

export function matchesIssueRequest(input: string, task: GithubTaskImport) {
  const request = parseGithubTaskInput(input, task.target.kind === 'issue' ? task.target.repository : undefined)
  const imported = readGithubTaskContext(task.context)
  return request?.kind === 'issue' && task.target.kind === 'issue' && imported?.context === task.context
    && imported.target.url === task.target.url && request.url.toLowerCase() === task.target.url.toLowerCase()
}

export function taskPreview(task: GithubTaskImport) {
  const content = task.context.split('\n').slice(3, -1).join('\n').trim()
  return content.replace(/^Title: /u, '').replace('\n\nDescription:\n', '\n\n')
    .replace('\n\nLabels: ', '\n\n').replace('\n\nComments:\n', '\n\n').trim()
}

export function taskSourceKey(subject: GithubTaskDraftSubject | undefined, workspaceId: string | null, target: GithubTaskTarget) {
  if (!subject?.tenantId || !subject.userId || !workspaceId || target.kind === 'pr') return null
  const url = target.url.toLowerCase()
  return 'codevalanche:task-source:v1:' + JSON.stringify([subject.tenantId, subject.userId, workspaceId, url])
}

// A missing route, archived task or failed read is not proof of deletion. Use
// Studio's scoped transcript check only for an existing cross-conversation link.
export async function checkTaskBinding(key: string | null, workspaceId: string, conversationId: string, signal: AbortSignal) {
  if (!key) return {}
  const existing = localStorage.getItem(key)?.trim()
  if (!existing || existing === conversationId) return {}
  // Never offer to replace a binding where admission cannot serialize the change.
  if (!navigator.locks || !crypto.subtle) return { existing }
  try {
    const path = codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversation", workspaceId)
    const query = new URLSearchParams({ slice: '1', conversationId: existing, limit: '1' })
    const response = await requestCodevalancheRoute(path + '?' + query, {
      signal, cache: 'no-store', timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
    })
    const deleted = !response.ok && isPermanentlyDeletedConversation(response.status, (await response.json())?.code)
    const current = localStorage.getItem(key)?.trim()
    if (deleted && current === existing) return { replacing: existing }
    return current && current !== conversationId ? { existing: current } : {}
  } catch { return { existing } }
}

// The source key already identifies the canonical URL. Leave out the envelope's
// random delimiters, safety note and Source line. Keep all reviewed details.
async function receiptKey(key: string, draft: string, task: GithubTaskImport) {
  const details = task.context.split('\n').slice(3, -1).join('\n')
  const parts = [draft, details].map(text => text.trim().replace(/\r\n?/gu, '\n'))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)))
  return key + ':sent:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// Keep the original URL → conversation index readable. A receipt records only
// the conversation that accepted this exact report, never a preview or a refusal.
export async function admitTaskSource(key: string, conversationId: string,
  report: { task: GithubTaskImport; draft: string; replacing?: string },
  run: (bind: (id: string) => void) => Promise<unknown>) {
  return navigator.locks.request(key, { ifAvailable: true }, async lock => {
    if (!lock) return { busy: true }
    const receipt = await receiptKey(key, report.draft, report.task)
    const existing = localStorage.getItem(key)?.trim()
    if (existing && existing !== conversationId && existing !== report.replacing) return { existing }
    const prior = localStorage.getItem(receipt)
    if (existing === conversationId && prior === existing) return { duplicate: true }
    const reservation = ' '.repeat(128)
    let destination: string | undefined
    try {
      if (!existing) localStorage.setItem(key, reservation)
      if (!prior) localStorage.setItem(receipt, reservation)
      const outcome = await run(id => {
        if (id && id !== 'draft-new' && !destination) destination = id
      })
      if (outcome === 'accepted') {
        if (!destination && conversationId !== 'draft-new') destination = conversationId
        if (destination) {
          localStorage.setItem(key, destination)
          localStorage.setItem(receipt, destination)
        }
      }
      return { outcome }
    } finally {
      if (!existing && localStorage.getItem(key) === reservation) localStorage.removeItem(key)
      if (!prior && localStorage.getItem(receipt) === reservation) localStorage.removeItem(receipt)
    }
  })
}
