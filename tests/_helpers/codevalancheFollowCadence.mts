import type { TestContext } from "node:test"

import {
  AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS,
  AGENT_CHAT_DESKTOP_RUN_FOLLOW_WAITING_INTERVAL_MS,
} from "../../app/studio/_components/containers/agentChatDesktopRunFollow.ts"

/**
 * The Studio follows a run whose stream ended on a 5 s cadence (10 s while a person holds the run), and the
 * lifecycle that owns the follow offers no seam for it, so every poll a test went through used to cost real
 * seconds. For the length of one test, a timer armed BY the follow loop (recognised by the file that arms it) at
 * exactly one of those two cadences fires on the next tick instead. The follow loop, the restore reads and the
 * order of events are untouched; every other timer and every other delay is the real one.
 */
export function followCadenceWithoutWaiting(t: TestContext): void {
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, "setTimeout", ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    const isFollowCadence = delay === AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS || delay === AGENT_CHAT_DESKTOP_RUN_FOLLOW_WAITING_INTERVAL_MS
    const armedByFollowLoop = isFollowCadence && /agentChatDesktopRunFollow\.ts/u.test(new Error().stack ?? "")
    return (realSetTimeout as (...parameters: unknown[]) => unknown)(handler, armedByFollowLoop ? 0 : delay, ...args)
  }) as unknown as typeof setTimeout)
}
