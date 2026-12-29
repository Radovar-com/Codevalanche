import type { RemoteConversation, RemoteMessage, RemoteOptions } from './types'
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string'
export function readWebRemoteOptions(input: unknown): RemoteOptions {
  if (!record(input) || input.ok === false || !Array.isArray(input.workspaces) || input.workspaces.length > 2000
    || input.conversations !== undefined && !Array.isArray(input.conversations)) throw Error('web_remote_options_invalid')
  const workspaces = input.workspaces.map(value => {
    if (!record(value) || !text(value.id) || !text(value.rootDir) || !value.rootDir) throw Error('web_remote_options_invalid')
    return { id: value.id, rootDir: value.rootDir, name: text(value.name) ? value.name : '' }
  })
  const rows = (input.conversations ?? []) as unknown[]
  if (rows.length > 2000) throw Error('web_remote_options_invalid')
  const seen = new Set<string>()
  // A conversation that cannot be read whole is left out; the others stay.
  const conversations: RemoteConversation[] = rows.flatMap(value => {
    if (!record(value) || !text(value.id) || !text(value.workspaceId) || !text(value.title)) return []
    if (seen.has(value.id)) throw Error('web_remote_options_invalid')
    seen.add(value.id)
    const list: unknown = value.messages ?? []
    if (!Array.isArray(list)) return []
    const messages = list.flatMap((message: unknown): RemoteMessage[] =>
      record(message) && text(message.id) && text(message.body) && (message.role === 'user' || message.role === 'assistant')
        ? [{ id: message.id, role: message.role, body: message.body }] : [])
    if (messages.length !== list.length) return []
    return [{ id: value.id, workspaceId: value.workspaceId, title: value.title, messages, modelId: text(value.modelId) ? value.modelId : null, permissionMode: text(value.permissionMode) ? value.permissionMode : null,
      ...(text(value.lastRunId) && /^[a-zA-Z0-9_-]{1,128}$/.test(value.lastRunId) ? { lastRunId: value.lastRunId } : {}),
      ...(text(value.updatedAt) ? { updatedAt: value.updatedAt } : {}), ...(text(value.reasoningEffort) ? { reasoningEffort: value.reasoningEffort } : {}) }]
  })
  return { workspaces, conversations, defaultModelId: record(input.defaults) && text(input.defaults.modelId) ? input.defaults.modelId : null }
}
