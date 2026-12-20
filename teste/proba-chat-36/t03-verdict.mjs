/** T03-B needs the native start of THIS message. An older run's Stop and
 * the queued user bubble can otherwise satisfy the UI checks together. */
export function ownStartedRun(events, conversation, prompt, previousRunIds = []) {
  if (!conversation || !prompt || !Array.isArray(events)) return null
  const previous = new Set(previousRunIds)
  const starts = events.filter(event => {
    const p = event?.payload
    if (!event?.runId || event.kind !== 'run.started' || previous.has(event.runId) ||
        p?.workspace?.conversationId !== conversation) return false
    const actual = p.studioSendV1?.prompt ?? p.workspace.queueRequest?.prompt
    return actual === prompt
  })
  if (starts.length !== 1) return null
  const id = starts[0].runId
  return events.some(event => event?.runId === id && (
    /^run\.(?:cancel\.requested|cancelled|finished|failed|interrupted|errored|aborted|completed)$/u.test(event.kind) ||
    (event.kind === 'tool.failed' && event.payload?.error?.code === 'external_agent_interrupted_by_runtime_restart')
  )) ? null : id
}

/** Never use a transient absence of Stop during hydration as proof of rest. */
export function recoveryProof(events, conversation, prompt) {
  const starts = events.filter(event => event?.kind === 'run.started' && event.runId &&
    event.payload?.workspace?.conversationId === conversation &&
    (event.payload.studioSendV1?.prompt ?? event.payload.workspace.queueRequest?.prompt) === prompt)
  if (starts.length !== 1) return { count: starts.length, runId: null, entered: false, resting: false }
  const runId = starts[0].runId
  const trail = events.slice(events.indexOf(starts[0]) + 1).filter(event => event?.runId === runId)
  const external = event => event.payload?.capabilityId === 'external_agent.run' &&
    event.payload?.providerId === 'external-agent' && event.payload?.toolCallId === 'external_' + runId
  const entered = trail.some(event => external(event) && event.kind === 'tool.provider_entered')
  const cancelled = trail.some(event => ['run.cancel.requested', 'run.cancelled'].includes(event.kind))
  const interrupted = trail.some(event => external(event) && event.kind === 'tool.failed' &&
    event.payload?.error?.code === 'external_agent_interrupted_by_runtime_restart')
  const finished = trail.some(event => event.kind === 'run.finished')
  const unissued = trail.length === 1 && trail[0].kind === 'run.failed' &&
    trail[0].payload?.reason === 'fn3_reservation_not_owned'
  return { count: 1, runId, entered, resting: !cancelled && (unissued || interrupted || finished) }
}
