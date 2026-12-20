export type CodevalancheAccountEntryMode = "signin" | "signup"

type AccountEntryState = {
  readonly phase?: string
  readonly errorCode?: string | null
  readonly capabilities?: { readonly accounts?: string }
}

type AccountEntryResult = {
  readonly ok?: boolean
  readonly error?: string
  readonly state?: AccountEntryState
}

type AccountEntryGlobal = {
  readonly fetch?: typeof fetch
  readonly codevalancheDesktop?: {
    readonly accountAuth?: {
      readonly start?: (mode: CodevalancheAccountEntryMode) => Promise<AccountEntryResult>
      readonly getState?: () => Promise<AccountEntryResult>
    }
  }
  readonly location?: { assign: (url: string) => void }
}

/**
 * A shell that reports `accounts: "disabled"` or `"misconfigured"` has no
 * native broker to start a flow with. `LoginModal` already branches on exactly
 * this (`nativeConfigured`) and sends the user to the sidecar's own web route
 * instead — the path that works. This client used to branch only on "does
 * `start` exist", which in the guest-only shell is always true, so every entry
 * point went into the bridge and came straight back out as a refusal.
 */
function hasNativeBroker(state: AccountEntryState | undefined): boolean {
  const accounts = state?.capabilities?.accounts
  return accounts === "configured"
}

/**
 * The shell answers `{ ok: true, state: { phase: "error", errorCode } }` when
 * the CALL succeeded but the OPERATION did not — `ok` reports the IPC, not the
 * sign-in. Reading only `ok` turned "accounts_disabled" into a success, which
 * is why both entry points appeared to do nothing at all: the sidebar menu
 * discarded the value and the settings panel skipped its error banner.
 */
function describeBridgeOutcome(result: AccountEntryResult | undefined): { readonly ok: boolean; readonly error: string | null } {
  if (result?.ok !== true || !isAccountEntryState(result.state)) {
    return { ok: false, error: result?.error || result?.state?.errorCode || "account_service_unavailable" }
  }
  if (result?.state?.phase === "error") {
    return { ok: false, error: result.state.errorCode || result?.error || "account_service_unavailable" }
  }
  return { ok: true, error: null }
}

function isAccountEntryState(state: AccountEntryState | undefined): state is AccountEntryState & { readonly phase: string } {
  return Boolean(state && typeof state.phase === "string" && [
    "idle",
    // The shell's own boot restore; see `restore_at_boot`.
    "restoring",
    "waiting_browser",
    "exchanging",
    "admitting",
    "success",
    "error",
  ].includes(state.phase))
}

export async function requestCodevalancheAccountEntry(
  mode: CodevalancheAccountEntryMode,
  globalLike: AccountEntryGlobal = globalThis as AccountEntryGlobal,
): Promise<{ readonly ok: boolean; readonly error: string | null }> {
  const bridge = globalLike.codevalancheDesktop?.accountAuth
  const start = bridge?.start
  const openWebEntry = async (): Promise<{ readonly ok: boolean; readonly error: string | null }> => {
    if (!globalLike.location?.assign || !globalLike.fetch) return { ok: false, error: "account_service_unavailable" }
    try {
      const response = await globalLike.fetch(codevalancheRoutePath("/api/codevalanche/auth/web/capabilities"), { credentials: "same-origin", cache: "no-store" })
      const capabilities = await response.json()
      if (!response.ok || !Array.isArray(capabilities.enabledBrokers) || capabilities.enabledBrokers.length === 0 || (mode === "signup" && capabilities.signup !== true)) {
        return { ok: false, error: "account_service_unconfigured" }
      }
      globalLike.location.assign(`${codevalancheRoutePath("/api/codevalanche/auth/web/start")}?mode=${mode}`)
      void recordDesktopAccountEvent("login_started")
      return { ok: true, error: null }
    } catch { return { ok: false, error: "account_service_unavailable" } }
  }

  if (typeof start !== "function") return openWebEntry()

  if (typeof bridge?.getState !== "function") return openWebEntry()
  // A shell that cannot answer explicitly for its own capabilities is treated
  // as having no broker: the web route is reachable in both shapes, the bridge
  // is not. Transport success alone is not capability evidence.
  const current = await bridge.getState().catch(() => undefined)
  if (current?.ok !== true || !isAccountEntryState(current.state) || !hasNativeBroker(current.state)) {
    return openWebEntry()
  }

  try {
    void recordDesktopAccountEvent("login_started")
    const result = await start(mode)
    const outcome = describeBridgeOutcome(result)
    if (outcome.ok && result.state?.phase === "success") void recordDesktopAccountEvent("login_succeeded")
    return outcome
  } catch {
    return { ok: false, error: "account_service_unavailable" }
  }
}
import { recordDesktopAccountEvent } from "./codevalancheDesktopAccountAnalytics.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"
