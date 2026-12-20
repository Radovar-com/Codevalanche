import type { CodevalancheDesktopUpdateState } from '../codevalancheDesktopUpdateUiContract.ts'
import type { CodevalancheDesktopUpdateStateOwner } from '../updates/codevalancheDesktopUpdateStateOwner.ts'
import { getStateNotificationClient } from './stateNotificationClient.ts'
import { readNotificationState } from './notificationStateRead.ts'
import { mayCacheUpdateObservation } from './updateObservationValidity.ts'

/** Keep the original cadence: its read snapshots also drive automatic checks. */
export function createNotificationUpdateOwner(input: {
  factory: (input: { readState: () => Promise<CodevalancheDesktopUpdateState> }) => CodevalancheDesktopUpdateStateOwner
  readState: () => Promise<CodevalancheDesktopUpdateState>
  client?: ReturnType<typeof getStateNotificationClient>
  scope?: () => string | null
}): CodevalancheDesktopUpdateStateOwner {
  const client = input.client ?? getStateNotificationClient()
  const owner = input.factory({ readState: () => readNotificationState('updates', input.readState, {
    client, scope: input.scope, accept: mayCacheUpdateObservation,
  }) })
  let interests = 0, release: (() => void) | null = null
  let wasHealthy = false
  return {
    ...owner,
    publishCommandResult(state) { client.forget('updates'); owner.publishCommandResult(state) },
    observe(observation) {
      const original = owner.observe(observation)
      interests++
      if (interests === 1) release = client.subscribe('updates', () => { void owner.refreshNow().catch(() => {}) }, healthy => {
        if (!healthy && wasHealthy) void owner.refreshNow().catch(() => {})
        wasHealthy = healthy
      })
      let active = true
      return { setIntervalMs: original.setIntervalMs, release() {
        if (!active) return
        active = false; original.release(); interests--
        if (interests === 0) { release?.(); release = null }
      } }
    },
  }
}
