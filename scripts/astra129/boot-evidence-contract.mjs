import assert from 'node:assert/strict'

/** The production fixture host's public lifecycle fields, excluding capabilities. */
export function projectDemandHostState(raw) {
  return { phase: raw.phase ?? null, nodePid: raw.nodePid ?? null,
    restartAttempt: raw.restartAttempt ?? null, restartsTotal: raw.restartsTotal ?? null }
}

/** Deliberate fixture takeover follows the real store's conflict ordering. */
export function nextFixtureSnapshotRevision(attemptedRevision, result) {
  if (result.state === 'saved') return null
  assert.ok(['conflict', 'stale'].includes(result.state), `Unexpected fixture save state: ${result.state}`)
  assert.ok(Number.isSafeInteger(result.stored?.revision) && result.stored.revision >= 0, 'fixture conflict must report its stored revision')
  return Math.max(attemptedRevision + 1, result.stored.revision + 1)
}

/** Assess observed DOM frames alongside the separately retained compositor images. */
export function assessBootCapture(capture, expectation) {
  const failures = []
  if (capture.documentStatus !== (expectation.documentStatus ?? 200)) failures.push(`document status: ${capture.documentStatus}`)
  if (!(capture.fcpMs > 0)) failures.push('missing measured FCP')
  if (!capture.frames?.length) failures.push('missing actual CDP compositor frames')
  if (capture.errors?.length) failures.push(...capture.errors.map(error => `browser exception: ${error}`))
  const visible = (capture.samples ?? []).filter(sample => !sample.covered)
  for (const sample of visible) {
    if (sample.title && sample.title !== expectation.title) failures.push(`wrong conversation exposed at ${sample.at} ms: ${sample.title}`)
    for (const href of sample.selectedLinks ?? []) {
      const selected = new URL(href, 'http://fixture.invalid')
      const workspaceId = selected.searchParams.get('workspaceId')
      const conversationId = selected.searchParams.get('conversationId')
      if (expectation.workspaceId && workspaceId && workspaceId !== expectation.workspaceId) failures.push(`wrong project exposed at ${sample.at} ms: ${workspaceId}`)
      if (expectation.conversationId && conversationId && conversationId !== expectation.conversationId) failures.push(`wrong conversation identity exposed at ${sample.at} ms: ${conversationId}`)
    }
    for (const forbidden of expectation.forbiddenMessages ?? []) {
      if (sample.messages?.some(message => message.includes(forbidden))) failures.push(`forbidden transcript exposed at ${sample.at} ms: ${forbidden}`)
    }
  }
  if (capture.final?.title !== expectation.title) failures.push(`final conversation: ${capture.final?.title ?? null}; expected ${expectation.title}`)
  if (expectation.message && !capture.final?.messages?.some(message => message.includes(expectation.message))) failures.push(`missing final transcript: ${expectation.message}`)
  if (expectation.draft && capture.final?.messages?.length) failures.push('draft displayed persisted transcript')
  if (expectation.readOnly !== undefined && capture.final?.readOnly !== expectation.readOnly) failures.push(`wrong read-only state: ${capture.final?.readOnly}`)
  if (!visible.some(sample => sample.title === expectation.title && (expectation.draft || sample.messages?.some(message => message.includes(expectation.message))))) {
    failures.push('expected conversation was never observed uncovered')
  }
  return [...new Set(failures)]
}

export function compareFcp(before, after) {
  const values = report => report.cases.filter(sample => sample.name === 'restore').map(sample => sample.fcpMs)
  const baseline = values(before)
  const changed = values(after)
  assert.ok(baseline.length >= 3 && changed.length >= 3, 'three restore FCP measurements are required on each revision')
  assert.ok([...baseline, ...changed].every(value => value > 0), 'every FCP must be measured')
  const median = array => [...array].sort((a, b) => a - b)[Math.floor(array.length / 2)]
  const beforeMedianMs = median(baseline)
  const afterMedianMs = median(changed)
  return { before: baseline, after: changed, beforeMedianMs, afterMedianMs, deltaMs: afterMedianMs - beforeMedianMs, allowanceMs: 0, passed: afterMedianMs <= beforeMedianMs }
}
