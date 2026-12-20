import { wrapCodevalancheUntrustedData } from "../agent/codevalancheUntrustedDataEnvelope.ts"

export type OpenArtifact = {
  pageId?: string
  version: number
  manualEdits: boolean
  selection?: {selector: string; text: string}
  board?: {id: string; selected: string[]; visible: string[]; chosen?: string}
}

type Prepare = () => Promise<OpenArtifact>
const sessions = new Map<string, Prepare>()
export function registerOpenPage(workspace: string, conversation: string, prepare: Prepare) {
  const key = JSON.stringify([workspace, conversation])
  sessions.set(key, prepare)
  return () => { if (sessions.get(key) === prepare) sessions.delete(key) }
}

export function openPageTurn(workspace?: string, conversation?: string | null) {
  if (!workspace || !conversation) return
  return sessions.get(JSON.stringify([workspace,conversation]))
}

export function pageTurnData(data: OpenArtifact) {
  return wrapCodevalancheUntrustedData({ source: "open artifact", content: JSON.stringify(data) })
}
