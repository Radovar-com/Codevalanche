import { readGithubTaskContext } from '../../../lib/codevalanche/workspace/git/githubTaskInput.ts'
import type { GithubTaskImport } from '../../../lib/codevalanche/workspace/git/githubTask.ts'
import type { CodevalancheAccountSubject } from '../../../lib/codevalanche/session/sessionTypes.ts'
export type GithubTaskDraftSubject = CodevalancheAccountSubject
export function githubTaskDraftStorageKey(subject: GithubTaskDraftSubject | undefined, workspaceId: string | null, conversationId: string): string | null {
  return subject && workspaceId ? `codevalanche:github-task:v1:${JSON.stringify([subject.tenantId, subject.userId, workspaceId, conversationId])}` : null
}
export function writeGithubTaskDraft(key: string | null, draft: string, task: GithubTaskImport) {
  if (!key) return
  try { localStorage.setItem(key, JSON.stringify({ draft, task })) } catch { /* The in-memory task remains usable when storage is full. */ }
}
export function readGithubTaskDraft(key: string | null, draft: string): GithubTaskImport | null {
  if (!key || !draft.trim()) return null
  try {
    const raw = localStorage.getItem(key)
    if (!raw || raw.length > 100_000) return null
    const saved = JSON.parse(raw)
    if (saved.draft !== draft || typeof saved.task?.context !== 'string' || saved.task.context.length > 40_000) return null
    const imported = readGithubTaskContext(saved.task.context)
    return imported && imported.target.url === saved.task.target?.url && Array.isArray(saved.task.unavailableFiles)
      ? { ...saved.task, ...imported } : null
  } catch { return null }
}
export function restoreGithubTaskQueuedDraft(key: string | null, body: string, displayBody: string) {
  const imported = readGithubTaskContext(body)
  if (imported) writeGithubTaskDraft(key, displayBody, { ...imported, truncated: body.includes('[…]'), unavailableFiles: [] })
  else if (key) { try { localStorage.removeItem(key) } catch { /* Optional continuity. */ } }
}
