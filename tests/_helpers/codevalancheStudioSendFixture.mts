import assert from "node:assert/strict"

import type { CodevalancheAgentProtocolFetch } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import type { AgentMessageResponses, AgentMessageSendFrames } from "../../lib/agent/codevalancheAgentMessage.generated.ts"
import type { CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

export const studioRunsPath = "/api/codevalanche-desktop/agent/runs"

type StudioFetchInit = Parameters<CodevalancheAgentProtocolFetch>[1]

export function readStudioSend(init: StudioFetchInit) {
  assert.equal(init?.method, "POST")
  assert.equal(init.headers?.accept, "text/event-stream")
  assert.ok(init.body)
  const command = JSON.parse(init.body) as {
    admissionKey: string
    incidentId?: string
    acceptedPrompt: string
    goal?: unknown
    workspace: {
      id: string | null
      rootRef: string
      conversationId: string | null
      queueClaim?: unknown
      queueRequest?: Record<string, unknown>
    }
    send: { toolInput: Record<string, unknown> }
  }
  assert.ok(command.admissionKey)
  assert.ok(command.send?.toolInput)
  return command
}

export function studioSendReceipt(init: StudioFetchInit, runId: string, state: CodevalancheAgentRunState) {
  const command = readStudioSend(init)
  const incidentId = command.incidentId ?? "fixture-incident"
  const receipt = {
    received: true as const,
    runId,
    incidentId,
    admissionKey: command.admissionKey,
    workspaceId: command.workspace.id ?? "fixture-workspace",
    conversationId: command.workspace.conversationId ?? "fixture-conversation",
    workspaceRoot: command.workspace.rootRef.slice("local:".length),
    toolCallId: `external_${runId}`,
    scheduledSeq: null,
    claimSeq: null,
    deliveredSeq: null,
    terminalSeq: null,
    stopRequestedSeq: null,
    stopConfirmedSeq: null,
  }
  return {
    requestId: "fixture-send",
    ok: true,
    runId,
    incidentId,
    state,
    receipt,
  } satisfies AgentMessageResponses["runs.start"] & { receipt: typeof receipt }
}

export function studioSendFrame(event: keyof AgentMessageSendFrames | "agent_event", data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export function studioSendResponse(body: BodyInit) {
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}
