import assert from 'node:assert/strict'
import { capturePngReceipt, isTrustedCaptureRevision } from './installer-capture-witness.ts'

export const k4Title = 'K4 · pornire fără rețea: conversațiile se văd'
// The integrated producer includes the canonical selection assertions from c2d6c13661.
const firstK4Witness = 'e747d0e255428ee54c0a695c834732032a19d0c2'

export function isTrustedK4Revision(commit: string) {
  return isTrustedCaptureRevision(commit, firstK4Witness)
}

export const k4CaptureName = {
  startup: 'K4-fara-retea-pornire',
  conversation: 'K4-fara-retea-conversatie',
}

export type K4Selection = {
  workspaceId: string | null
  conversationId: string | null
  sidebarWorkspaceId: string | null
  sidebarConversationId: string | null
  sidebarCurrent: string | null
}

type Launch = {
  pid: number
  runId: string
  startedAt: number
  exeSha256: string
  pulse: { testMode: boolean, pid: number, runId: string, version: string, homeReadyAtEpochMs: number | null }
  selection: K4Selection
}

export function k4OfflineWitness(before: Launch, after: Launch, startupCapture: Buffer, conversationCapture: Buffer) {
  for (const launch of [before, after]) {
    const { pulse, selection } = launch
    assert(pulse.testMode === true && pulse.pid === launch.pid && pulse.runId === launch.runId,
      'K4 readiness does not match the launched instance')
    assert(selection.workspaceId && selection.conversationId && selection.workspaceId === selection.sidebarWorkspaceId
      && selection.conversationId === selection.sidebarConversationId && selection.sidebarCurrent === 'page',
      'K4 conversation selection changed')
  }
  assert(before.runId !== after.runId && before.startedAt < after.startedAt, 'K4 restart was not observed')
  assert(/^[0-9a-f]{64}$/u.test(before.exeSha256) && before.exeSha256 === after.exeSha256, 'K4 executable changed')
  assert.deepEqual(after.selection, before.selection, 'K4 conversation selection changed')
  return {
    networkBoundary: 'application-proxy-cut',
    before,
    after,
    captures: {
      startup: capturePngReceipt(k4CaptureName.startup, startupCapture),
      conversation: capturePngReceipt(k4CaptureName.conversation, conversationCapture),
    },
  }
}
