import type { CodevalancheDesktopSettingsClientResult } from "./codevalancheDesktopSettingsClient.ts"

/** Raised by the settings dialog after a successful save; every reader reloads. */
export const CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT = "codevalanche-desktop-settings-changed"

/**
 * WHY THIS EXISTS.
 *
 * Every surface that follows a preference — the browser link destination, the
 * integrated shell, the per-workspace Git card — read settings on mount and
 * again on the change event, and each of them protected only its own unmount.
 * Two reads in flight at once are ordinary here (mount, then the save's event),
 * and nothing ordered their replies: the reply that arrived last won, even when
 * it answered the older question. The stored document stayed correct while the
 * consumer acted on the value the user had just replaced.
 *
 * A generation is the whole mechanism. A read takes the next one before it
 * asks; it may publish only if it is still the newest question when it answers.
 * Four different things retire an outstanding read and they are kept distinct
 * on purpose:
 *
 *   - a NEWER READ started (overlapping requests)
 *   - a CONFIRMED SAVE arrived (`adopt`) — the authoritative answer is already
 *     in hand, so no reply from before it may overwrite it
 *   - the SCOPE changed (another workspace, another identity)
 *   - the reader was CANCELLED (unmount)
 *
 * It deliberately does NOT abort anything, cache anything, or write anything.
 * The settings authority, its lock and its compare-and-set are untouched.
 */
type CodevalancheDesktopSettingsReadOrder = {
  /** Take the token for a read that is about to be dispatched. */
  begin(): number
  /**
   * Adopt an answer that needs no read: a confirmed save, or a write's own
   * normalized response. Retires every read already in flight.
   */
  adopt(): number
  /** True while no newer read, adoption, scope change or cancel has happened. */
  isCurrent(token: number): boolean
  /**
   * Re-key the reader. A different key (workspace, profile) makes every
   * outstanding token stale, and returns true when the key actually moved.
   */
  rescope(key: string | null): boolean
  /** Retire everything; nothing may publish afterwards. */
  cancel(): void
}

export function createCodevalancheDesktopSettingsReadOrder(
  key: string | null = null,
): CodevalancheDesktopSettingsReadOrder {
  let generation = 0
  let scope = key
  let cancelled = false
  return {
    begin() {
      generation += 1
      return generation
    },
    adopt() {
      generation += 1
      return generation
    },
    isCurrent(token: number) {
      return !cancelled && token === generation
    },
    rescope(next: string | null) {
      if (next === scope) return false
      scope = next
      generation += 1
      return true
    },
    cancel() {
      cancelled = true
      generation += 1
    },
  }
}

/**
 * The settings document a `codevalanche-desktop-settings-changed` event carries,
 * when it carries one and it is valid.
 *
 * The dialog publishes its accepted result on this event, which means a reader
 * does not have to ask for what it has just been handed — and a read that was
 * already in flight when it arrived must not be allowed to undo it.
 */
function readCodevalancheDesktopSettingsChangedResult(
  event: Event,
): CodevalancheDesktopSettingsClientResult | null {
  const detail = (event as CustomEvent<{ settingsResult?: CodevalancheDesktopSettingsClientResult }>).detail
  const result = detail && typeof detail === "object" ? detail.settingsResult : undefined
  return result && result.ok === true && result.settings ? result : null
}

/**
 * One preference reader, ordered.
 *
 * `select` turns a settings document into the value the surface keeps, and
 * `publish` is the only way that value reaches the surface — so an answer that
 * lost its turn simply never gets there. A read that fails leaves the previous
 * value alone, which is what every one of these consumers already did.
 */
export function createCodevalancheDesktopSettingsReader<T>(input: {
  readonly read: () => Promise<CodevalancheDesktopSettingsClientResult | null | undefined>
  readonly select: (result: CodevalancheDesktopSettingsClientResult) => T
  readonly publish: (value: T) => void
  /** Some readers act on any answered document; others only on an `ok` one. */
  readonly requireOk?: boolean
  readonly key?: string | null
}): {
  readonly load: () => Promise<"applied" | "superseded" | "unusable">
  readonly handleChanged: (event: Event) => void
  readonly rescope: (key: string | null) => void
  readonly cancel: () => void
  readonly order: CodevalancheDesktopSettingsReadOrder
} {
  const order = createCodevalancheDesktopSettingsReadOrder(input.key ?? null)
  const requireOk = input.requireOk !== false
  async function load(): Promise<"applied" | "superseded" | "unusable"> {
    const token = order.begin()
    let result: CodevalancheDesktopSettingsClientResult | null | undefined
    try {
      result = await input.read()
    } catch {
      return "unusable"
    }
    if (!result || (requireOk ? result.ok !== true : !result.settings)) return "unusable"
    if (!order.isCurrent(token)) return "superseded"
    input.publish(input.select(result))
    return "applied"
  }
  return {
    load,
    handleChanged(event: Event) {
      const saved = readCodevalancheDesktopSettingsChangedResult(event)
      if (!saved) {
        void load()
        return
      }
      // The newest APPLIED effect, with no round trip and nothing to race.
      order.adopt()
      input.publish(input.select(saved))
    },
    rescope(key: string | null) {
      order.rescope(key)
    },
    cancel() {
      order.cancel()
    },
    order,
  }
}
