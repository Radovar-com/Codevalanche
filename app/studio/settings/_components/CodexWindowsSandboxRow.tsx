"use client"

import { useEffect, useState, useSyncExternalStore } from "react"

import { Button } from "@/components/ui/button"
import type { CodexWindowsElevatedSandboxState } from "@/lib/desktop/codexCliWindowsElevatedSandbox"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"
import { readSandboxDisplay } from "../../../../lib/generated/contracts/workspace-routes/windows-sandbox-display.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const CODEX_WINDOWS_SANDBOX_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/codex/windows-sandbox")
const CODEX_WINDOWS_SANDBOX_ROW_TEST_ID = "codevalanche-codex-windows-sandbox"

type SandboxFetch = (input: string, init?: RequestInit) => Promise<Response>
const defaultFetch: SandboxFetch = (url, init) => requestCodevalancheRoute(url, { ...init, credentials: "same-origin" })

function readState(body: unknown): CodexWindowsElevatedSandboxState | null {
  const status = typeof body === "object" && body !== null ? (body as { status?: { state?: unknown } }).status : null
  const state = status?.state
  return state === "ready" || state === "setupNeeded" || state === "updateNeeded" ? state : null
}

type SandboxRowState = Readonly<{
  state: CodexWindowsElevatedSandboxState | null
  running: boolean
  failed: boolean
}>

const INITIAL_SANDBOX_ROW: SandboxRowState = { state: null, running: false, failed: false }

/** Operation state survives the selected detail unmounting. */
export function createCodexWindowsSandboxOwner() {
  const rows = new Map<string, SandboxRowState>()
  const listeners = new Set<() => void>()
  return {
    read: (key: string) => rows.get(key) ?? INITIAL_SANDBOX_ROW,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update(key: string, state: SandboxRowState) {
      rows.set(key, state)
      for (const listener of listeners) listener()
    },
  }
}

const sandboxOwners = new WeakMap<object, ReturnType<typeof createCodexWindowsSandboxOwner>>()

/** Reuse the browser profile owner across Settings dialog instances. */
export function getCodexWindowsSandboxOwner(profileOwner: object) {
  let owner = sandboxOwners.get(profileOwner)
  if (!owner) {
    owner = createCodexWindowsSandboxOwner()
    sandboxOwners.set(profileOwner, owner)
  }
  return owner
}

/**
 * Settings > AI Providers > Codex: Codex's own elevated Windows sandbox
 * (owner, 19 Oct 2026). One label, one line, and — until it is set up — one
 * button that starts Codex's own one-time setup; Windows then shows its UAC
 * prompt. Absent off Windows and whenever Codex cannot answer.
 */
export function CodexWindowsSandboxRow(input: {
  readonly fetchImpl?: SandboxFetch
  readonly connectionId?: string
  readonly revision?: string
  readonly owner?: ReturnType<typeof createCodexWindowsSandboxOwner>
} = {}) {
  const fetchImpl = input.fetchImpl ?? defaultFetch
  const active = useCodevalancheDesktopSettingsSectionActive()
  const [localOwner] = useState(createCodexWindowsSandboxOwner)
  const owner = input.owner ?? localOwner
  const key = JSON.stringify([input.connectionId ?? null, input.revision ?? null])
  const endpoint = input.connectionId
    ? CODEX_WINDOWS_SANDBOX_ENDPOINT + "?" + new URLSearchParams({ connectionId: input.connectionId })
    : CODEX_WINDOWS_SANDBOX_ENDPOINT
  const { state, running, failed } = useSyncExternalStore(owner.subscribe, () => owner.read(key), () => INITIAL_SANDBOX_ROW)

  useEffect(() => {
    const before = owner.read(key)
    if (!active || before.running) return
    let live = true
    const observe = async () => {
      const body = await readSandboxDisplay(await fetchImpl(endpoint, { method: "GET", cache: "no-store" }))
      if (!live || owner.read(key) !== before || body?.ok !== true) return
      if (body.supported === false) {
        owner.update(key, INITIAL_SANDBOX_ROW)
        return
      }
      const state = body.supported === true ? readState(body) : null
      if (state) {
        owner.update(key, { ...before, state, failed: state !== "ready" && before.failed })
      }
    }
    // No answer, no row.
    void observe().catch(() => undefined)
    return () => { live = false }
  }, [active, endpoint, fetchImpl, key, owner])

  if (!state) return null

  async function setUp() {
    const before = owner.read(key)
    if (!before.state || before.state === "ready" || before.running) return
    owner.update(key, { ...before, running: true, failed: false })
    let next: CodexWindowsElevatedSandboxState | null
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ action: "setup" }),
      })
      const body: unknown = await response.json()
      next = body && typeof body === "object" && "ok" in body && body.ok === true ? readState(body) : null
    } catch {
      // A failing request retains the last observed state so setup can be retried.
      next = null
    }
    owner.update(key, { state: next ?? before.state, running: false, failed: next !== "ready" })
  }

  const description = state === "ready"
    ? settingsT("settings.codexWindowsSandbox.ready")
    : state === "updateNeeded" ? settingsT("settings.codexWindowsSandbox.updateNeeded") : settingsT("settings.codexWindowsSandbox.setupNeeded")
  return (
    <section className="min-w-0 px-4 py-2" aria-label={settingsT("settings.codexWindowsSandbox.title")} data-testid={CODEX_WINDOWS_SANDBOX_ROW_TEST_ID} data-state={state}>
      <div className="flex min-w-0 items-center justify-between gap-4">
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.codexWindowsSandbox.title")}</div>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{description}</p>
          {running ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="status">{settingsT("settings.codexWindowsSandbox.waiting")}</p> : null}
          {failed && !running ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="alert">{settingsT("settings.codexWindowsSandbox.failed")}</p> : null}
        </div>
        {state !== "ready" && !running ? (
          <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => void setUp()}>
            {state === "updateNeeded" ? settingsT("settings.codexWindowsSandbox.update") : settingsT("settings.codexWindowsSandbox.setUp")}
          </Button>
        ) : null}
      </div>
    </section>
  )
}
