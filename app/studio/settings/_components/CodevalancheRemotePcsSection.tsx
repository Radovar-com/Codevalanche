"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { useNowMs } from "@/hooks/useNowMs"
import { CopyButton } from "@/components/ui/copy-button"
import {
  isCodevalancheMobileDeviceAwaitingApproval,
  isCodevalancheMobileDeviceOnline,
  readCodevalancheDesktopMobileBridge,
  readCodevalancheMobilePairingResult,
  type CodevalancheMobileBridgeApi,
  type CodevalancheMobileBridgeDevice,
  type CodevalancheMobileBridgeState,
} from "@/lib/desktop/codevalancheDesktopMobileBridge"
import { isCodevalancheDesktopMobileBridgeStateResult } from "@/lib/desktop/host-contract/codevalancheDesktopHostMobileBridgeSchemas"
import {
  readCodevalancheRemotePcsClient,
  refreshCodevalancheRemotePcs,
} from "@/lib/desktop/codevalancheRemotePcs"
import { useCodevalancheRemotePcs } from "@/lib/desktop/useCodevalancheRemotePcs"
import {
  formatCodevalancheSettingsRelativeTime,
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization"
import { scheduleCancellableBrowserTimeout, startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles"
import { CodevalancheMobileBridgeDeviceList } from "./CodevalancheMobileBridgeDeviceList"
import {
  CodevalancheRemotePcConnect,
  CodevalancheRemotePcList,
  describeCodevalancheRemotePcConnectError,
  type CodevalancheRemotePcConnectPhase,
} from "./CodevalancheRemotePcList"

/** While a PC waits for the other one's Allow, one cheap check this often. */
const APPROVAL_POLL_MS = 3_000

/**
 * Settings → Connections → Computers (several PCs, part 4, 18 Dec 2026).
 *
 * Two cards: the computers THIS PC can see (paste a key, wait for Allow, see
 * their state and load), and the computers that can see THIS PC (make a key,
 * Allow or Refuse who asks). The whole section draws nothing unless the
 * `remotePcs` switch is on; phone access is a separate switch.
 */
export function CodevalancheRemotePcsSection() {
  const { enabled, pcs, unreadable } = useCodevalancheRemotePcs()
  const [now, setNow] = useState(() => Date.now())
  const [work, setWork] = useState<"idle" | "busy">("idle")
  const busy = work === "busy"
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [phase, setPhase] = useState<CodevalancheRemotePcConnectPhase>({ kind: "closed" })

  // Load ages are read against a clock that moves with the list.
  useEffect(() => { setNow(Date.now()) }, [pcs])

  // Waiting for the other PC's Allow: a check every 3 s until it answers.
  const waitingId = phase.kind === "waiting" ? phase.pc.id : null
  useEffect(() => {
    if (!waitingId) return
    const client = readCodevalancheRemotePcsClient()
    if (!client) return
    let active = true
    const stop = startVisibleCompletionScheduledBrowserPoll(async () => {
      const answer = await client.check(waitingId)
      if (!active || !answer.ok || !answer.pc || answer.pc.state === "waitingForApproval") return
      setPhase({ kind: "ended", pc: answer.pc })
      void refreshCodevalancheRemotePcs()
    }, APPROVAL_POLL_MS)
    return () => { active = false; stop() }
  }, [waitingId])

  const connect = useCallback(async (key: string) => {
    const client = readCodevalancheRemotePcsClient()
    if (!client) return
    setPhase({ kind: "paste", error: null, working: true })
    const answer = await client.connect(key)
    if (!answer.ok) {
      setPhase({ kind: "paste", error: describeCodevalancheRemotePcConnectError(answer.error), working: false })
      return
    }
    setPhase(answer.pc.state === "waitingForApproval" ? { kind: "waiting", pc: answer.pc } : { kind: "ended", pc: answer.pc })
    void refreshCodevalancheRemotePcs()
  }, [])

  async function rename(pcId: string, name: string): Promise<string | null> {
    const client = readCodevalancheRemotePcsClient()
    const answer = client ? await client.rename(pcId, name) : null
    await refreshCodevalancheRemotePcs()
    return answer?.ok ? null : settingsT("settings.remotePcs.error.renameFailed")
  }

  async function forget(pcId: string) {
    const client = readCodevalancheRemotePcsClient()
    if (!client || busy) return
    setWork("busy")
    setActionError(null)
    setNotice(null)
    const name = pcs.find((pc) => pc.id === pcId)?.name ?? ""
    try {
      const answer = await client.forget(pcId)
      if (!answer.ok) setActionError(settingsT("settings.remotePcs.error.removeFailed"))
      // The other PC did not answer: say plainly it still lists this one.
      else if (!answer.confirmed) setNotice(settingsT("settings.remotePcs.removedNotTold", { name }))
      if (phase.kind !== "closed" && phase.kind !== "paste" && phase.pc.id === pcId) setPhase({ kind: "closed" })
    } finally {
      setWork("idle")
    }
    await refreshCodevalancheRemotePcs()
  }

  if (enabled !== true) return null
  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid="codevalanche-remote-pcs-section">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.remotePcs.title")}</h3>
      <div className={SETTINGS_CARD_CLASS}><div className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 basis-60">
            <div className="text-platform-label font-semibold text-[var(--cv-fg)]">{settingsT("settings.remotePcs.othersTitle")}</div>
            <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.remotePcs.othersDescription")}</p>
          </div>
          {phase.kind === "closed" ? (
            <CodevalancheRemotePcConnect phase={phase} onOpen={() => setPhase({ kind: "paste", error: null, working: false })} onClose={() => setPhase({ kind: "closed" })} onSubmit={(key) => void connect(key)} />
          ) : null}
        </div>
        {phase.kind === "closed" ? null : (
          <div className="mt-4">
            <CodevalancheRemotePcConnect phase={phase} onOpen={() => undefined} onClose={() => setPhase({ kind: "closed" })} onSubmit={(key) => void connect(key)} />
          </div>
        )}
        <div className="mt-4">
          {unreadable
            ? <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{settingsT("settings.cli.failure.tryAgain")}</p>
            : <CodevalancheRemotePcList pcs={pcs} now={now} busy={busy} onRename={rename} onForget={(pcId) => void forget(pcId)} />}
        </div>
        {actionError ? <p role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]">{actionError}</p> : null}
        {notice ? <p role="status" className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-remote-pc-removed-note">{notice}</p> : null}
      </div></div>
      <CodevalancheRemotePcsHostCard />
    </section>
  )
}

/** mm:ss from digits only. */
function formatCountdown(remainingMs: number): string {
  const total = Math.max(0, Math.ceil(remainingMs / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

async function localPcState(bridge: CodevalancheMobileBridgeApi) {
  const request = { scope: "local_pc" } as const
  const state = await bridge.getState(request)
  if (!isCodevalancheDesktopMobileBridgeStateResult(state, request) || state.ok !== true) throw new Error("local_pc_unavailable")
  return state
}

/**
 * The host side: make a one-use key for another computer, and Allow or
 * Refuse the computer that pasted it. Uses the Devices screen's own commands
 * (`mobileBridge.*`) and its row; only PCs are listed here.
 */
function CodevalancheRemotePcsHostCard() {
  const [state, setState] = useState<CodevalancheMobileBridgeState | null>(null)
  const [pcs, setPcs] = useState<CodevalancheMobileBridgeDevice[]>([])
  const [key, setKey] = useState<{ value: string; expiresAt: number } | null>(null)
  const [work, setWork] = useState<"idle" | "busy">("idle")
  const busy = work === "busy"
  const [error, setError] = useState<string | null>(null)
  const knownRef = useRef<Set<string> | null>(null)
  const pendingRef = useRef<AbortController | null>(null)
  useEffect(() => () => pendingRef.current?.abort(), [])

  const refresh = useCallback(async () => {
    const bridge = readCodevalancheDesktopMobileBridge()
    if (!bridge || typeof bridge.listDevices !== "function") return
    const listDevices = bridge.listDevices.bind(bridge)
    // A failed read keeps what is shown; the next read decides.
    const read = await Promise.resolve().then(() => Promise.all([localPcState(bridge), listDevices()])).catch(() => null)
    if (!read) return
    const [nextState, listed] = read
    setState(nextState)
    if (listed.ok !== true || !Array.isArray(listed.devices)) return
    const next = listed.devices.filter((device) => device.deviceKind === "pc")
    setPcs(next)
    // A key is single use: once a new computer has spent it, it is gone.
    const known = knownRef.current
    if (known && next.some((device) => !known.has(device.deviceId))) {
      knownRef.current = null
      setKey(null)
    }
  }, [])

  const waiting = pcs.some(isCodevalancheMobileDeviceAwaitingApproval)
  useEffect(() => startVisibleCompletionScheduledBrowserPoll(refresh, key || waiting ? APPROVAL_POLL_MS : 15_000), [refresh, key, waiting])

  // The countdown reads the app's one shared second clock; the key goes once,
  // when it expires.
  const nowMs = useNowMs(1_000, { enabled: key !== null })
  const remainingMs = key ? Math.max(0, key.expiresAt - nowMs) : null
  useEffect(() => {
    if (!key) return
    return scheduleCancellableBrowserTimeout(() => { setKey(null); knownRef.current = null }, Math.max(0, key.expiresAt - Date.now()))
  }, [key])

  const bridge = readCodevalancheDesktopMobileBridge()
  if (!bridge) return null

  async function makeKey() {
    const current = readCodevalancheDesktopMobileBridge()
    if (!current || busy || pendingRef.current) return
    const pending = new AbortController()
    pendingRef.current = pending
    setWork("busy")
    setError(null)
    try {
      let status = await localPcState(current)
      if (pending.signal.aborted) return
      if (status.status === "disabled" && status.accessEnabled === false) {
        const enabled = await current.enable?.()
        if (enabled?.ok !== true || enabled.accessEnabled !== true) throw new Error("local_pc_unavailable")
        if (pending.signal.aborted) return
        status = await localPcState(current)
      }
      // Enabling starts the TLS listener asynchronously. Only reads may
      // repeat while it starts. Never retry enable or openPairing.
      const deadline = Date.now() + 45_000
      while (status.status === "starting" && status.accessEnabled && Date.now() < deadline) {
        await new Promise<void>(resolve => {
          const finish = () => { pending.signal.removeEventListener("abort", cancel); resolve() }
          const stop = scheduleCancellableBrowserTimeout(finish, 250)
          const cancel = () => { stop(); finish() }
          pending.signal.addEventListener("abort", cancel, { once: true })
          if (pending.signal.aborted) cancel()
        })
        if (pending.signal.aborted) return
        status = await localPcState(current)
      }
      if (pending.signal.aborted) return
      if (status.status !== "ready" || status.pairing !== "available") throw new Error("local_pc_unavailable")
      knownRef.current = new Set(pcs.map((device) => device.deviceId))
      const result = readCodevalancheMobilePairingResult(await current.openPairing())
      // The listener goes on the home network only now, for this key.
      if (result.ok === true && (result.endpoints?.length ?? 0) > 0
          && typeof result.pairingKey === "string" && typeof result.expiresAt === "number") {
        setKey({ value: result.pairingKey, expiresAt: result.expiresAt })
      } else {
        knownRef.current = null
        setError(settingsT("settings.remotePcs.error.keyFailed"))
      }
    } catch {
      knownRef.current = null
      setError(settingsT("settings.remotePcs.error.keyFailed"))
    } finally {
      pendingRef.current = null
      setWork("idle")
    }
    if (!pending.signal.aborted) await refresh()
  }

  async function act(run: () => Promise<{ ok?: boolean } | undefined>, failure: string) {
    if (busy) return
    setWork("busy")
    setError(null)
    try {
      const result = await run()
      if (result?.ok !== true) setError(failure)
    } catch {
      setError(failure)
    } finally {
      setWork("idle")
    }
    await refresh()
  }

  return (
    <div className={`${SETTINGS_CARD_CLASS} mt-3`} data-testid="codevalanche-remote-pcs-host"><div className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-60">
          <div className="text-platform-label font-semibold text-[var(--cv-fg)]">{settingsT("settings.remotePcs.hostTitle")}</div>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.remotePcs.hostDescription")}</p>
        </div>
        {key || busy ? null : (
          <Button type="button" variant="outline" onClick={() => void makeKey()} data-testid="codevalanche-remote-pc-make-key">
            {settingsT("settings.remotePcs.letConnect")}
          </Button>
        )}
      </div>
      {key ? (
        <div className="mt-4 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface-raised)] p-4" data-testid="codevalanche-remote-pc-key">
          <div className="flex items-center gap-2">
            <code dir="ltr" className="min-w-0 flex-1 truncate rounded-[var(--cv-radius-control)] bg-[var(--cv-surface)] px-2 py-1.5 font-mono text-platform-caption text-[var(--cv-fg)]">
              {key.value}
            </code>
            <CopyButton value={key.value} label={settingsT("settings.remotePcs.copyKey")} copiedLabel={settingsT("settings.connections.copied")} />
          </div>
          <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.remotePcs.hostKeyHelp")}</p>
          {remainingMs !== null ? (
            <p className="mt-1 text-platform-caption font-semibold text-[var(--cv-fg-secondary)]">
              {settingsT("settings.remotePcs.keyExpiresIn", { time: formatCountdown(remainingMs) })}</p>
          ) : null}
          <div className="mt-3 flex justify-end">
            <Button type="button" variant="outline" size="sm" onClick={() => { setKey(null); knownRef.current = null }}>{settingsT("settings.remotePcs.hide")}</Button>
          </div>
        </div>
      ) : null}
      <CodevalancheMobileBridgeDeviceList
        devices={pcs}
        isOnline={(device) => isCodevalancheMobileDeviceOnline(device, state, Date.now())}
        formatLastSeen={formatCodevalancheSettingsRelativeTime}
        busy={busy}
        onRename={typeof bridge.renameDevice === "function" ? async (deviceId, name) => {
          const result = await bridge.renameDevice!(deviceId, name).catch(() => null)
          await refresh()
          return result?.ok === true ? null : settingsT("settings.connections.error.renameFailed")
        } : null}
        onRevoke={(deviceId) => void act(() => bridge.revokeDevice!(deviceId), settingsT("settings.remotePcs.error.removeFailed"))}
        onApprove={typeof bridge.approveDevice === "function"
          ? (deviceId) => void act(() => bridge.approveDevice!(deviceId), settingsT("settings.connections.error.approveFailed"))
          : null}
        onRevokeAll={null}
      />
      {error ? <p role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]">{error}</p> : null}
    </div></div>
  )
}
