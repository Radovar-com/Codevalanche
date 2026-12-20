import { getEnvironment } from "../config/environment.ts"
import {
  getCodevalancheDesktopRemoteKillSwitch,
  isCodevalancheFeatureRemotelyDisabled,
  type CodevalancheDesktopRemoteKillSwitchObservation,
  type CodevalancheDesktopRemoteKillSwitchStore,
  type CodevalancheDesktopVerifiedFeed,
} from "./codevalancheDesktopRemoteKillSwitch.ts"
import {
  codevalancheDesktopLiveStateChangeFor,
  registerLiveStateSource,
  type CodevalancheDesktopLiveStateChange,
} from "./codevalancheDesktopLiveStatePublisher.ts"

/**
 * Astra 131: the shell answers feature-flags from the published `phoneCompanion`
 * bit, so a statement that flips it is applied only once the shell fenced it.
 * Everything else in the statement applies at once, so a Computer Use kill is
 * never delayed. The kill switch and the feed read stay as they are; the
 * process-wide store is wrapped instead, and every caller that observes a feed
 * through `getCodevalancheDesktopRemoteKillSwitch` reaches the wrapper.
 *
 * While the publisher is not started the fence applies at once, so the
 * wrapper changes nothing then.
 */

const PHONE_COMPANION = "phoneCompanion"

type KillSwitchCell = typeof globalThis & {
  __codevalancheDesktopRemoteKillSwitch?: { key: string; store: CodevalancheDesktopRemoteKillSwitchStore }
}

const fenced = new WeakSet<CodevalancheDesktopRemoteKillSwitchStore>()

/** The `phoneCompanion` reading a verified statement names, if it names one the store understands. */
function namedCompanion(feed: CodevalancheDesktopVerifiedFeed): boolean | undefined {
  if (!feed || feed.ok !== true || !feed.body || typeof feed.body !== "object") return undefined
  const features = feed.body.remoteFeatures
  if (!features || typeof features !== "object" || Array.isArray(features) || !Object.hasOwn(features, PHONE_COMPANION)) return undefined
  const value = (features as Record<string, unknown>)[PHONE_COMPANION]
  return value === "disabled" ? true : value === "enabled" ? false : undefined
}

/**
 * `store` with the `phoneCompanion` part of a flipping statement applied
 * through `liveState`. The answer for that part is the one it is expected to
 * have; the feed read does not wait for it.
 */
export function fenceCodevalancheDesktopRemoteKillSwitchStore(
  store: CodevalancheDesktopRemoteKillSwitchStore,
  liveState: CodevalancheDesktopLiveStateChange,
): CodevalancheDesktopRemoteKillSwitchStore {
  const companionDisabled = () => store.read().features.phoneCompanion?.disabled === true
  const wrapped: CodevalancheDesktopRemoteKillSwitchStore = {
    read: store.read,
    subscribe: store.subscribe,
    observe(feed): CodevalancheDesktopRemoteKillSwitchObservation {
      const named = namedCompanion(feed)
      if (named === undefined || named === companionDisabled() || !feed.ok) return store.observe(feed)
      const { [PHONE_COMPANION]: _deferred, ...others } = feed.body.remoteFeatures as Record<string, unknown>
      const first = store.observe({ ok: true, body: { ...feed.body, remoteFeatures: others } })
      // The store keeps its own rules: a stale statement applies nothing and
      // the settle then publishes the value that stayed.
      let last: CodevalancheDesktopRemoteKillSwitchObservation = first
      const pending = liveState(() => { last = store.observe(feed) }, () => named)
      if (!pending) {
        return first.outcome === "applied" || last.outcome === "applied"
          ? { changed: first.changed || last.changed, outcome: "applied" }
          : last
      }
      void pending.catch(() => undefined)
      return { changed: true, outcome: "applied" }
    },
  }
  fenced.add(wrapped)
  return wrapped
}

/** Wraps the process-wide store (once) for the process-wide publisher. */
export function installCodevalancheDesktopRemoteKillSwitchLiveState(env: NodeJS.ProcessEnv = getEnvironment()): void {
  const store = getCodevalancheDesktopRemoteKillSwitch(env)
  const cell = (globalThis as KillSwitchCell).__codevalancheDesktopRemoteKillSwitch
  if (fenced.has(store) || cell?.store !== store) return
  cell.store = fenceCodevalancheDesktopRemoteKillSwitchStore(store, codevalancheDesktopLiveStateChangeFor("phoneCompanionRemoteDisabled"))
}

installCodevalancheDesktopRemoteKillSwitchLiveState()
// Reading the bit loads the persisted state.
registerLiveStateSource("phoneCompanionRemoteDisabled", () => isCodevalancheFeatureRemotelyDisabled(PHONE_COMPANION))
