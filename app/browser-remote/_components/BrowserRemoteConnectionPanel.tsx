"use client"

import {Button} from "@/components/ui/button"
import {Card} from "@/components/ui/card"
import {Banner} from "@/components/ui/banner"
import {formatCodevalancheVisibleFailureSentence} from "@/lib/agent/codevalancheUserFacingFailure"

import { useEffect, useRef, useState } from "react"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import type { BrowserRemotePairing, BrowserRemoteState, BrowserRemoteTransport } from "@/lib/browser-remote/browserRemoteTransportContracts"
import { SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles"

/** Pairing/vault/revocation operations are owned by the transport entry, not this presentation. */
export function BrowserRemoteConnectionPanel(input: {
  transport: BrowserRemoteTransport
  pcIdentity: { name: string; bridgeId: string } | null
  loadSavedPairing: () => Promise<BrowserRemotePairing | null>
  requestPairing: () => Promise<BrowserRemotePairing | null>
  /** Supply only when a real companion revocation operation is wired. */
  onRevokeBrowser?: () => Promise<void>
  /** Existing callback can represent local erasure without claiming host-list revocation. */
  revokeMode?: "local-forget"
}) {
  const { translator } = useCodevalancheLocalization()
  const t: typeof translator.t = (key, values) => formatCodevalancheVisibleFailureSentence(translator.t(key, values), () => translator.t("common.tryAgain"))
  const [state, setState] = useState<BrowserRemoteState>(input.transport.state)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmRevoke, setConfirmRevoke] = useState(false)
  const confirmationSelection = useRef<{ deviceId: string; bridgeId: string } | null>(null)
  const localForget = input.revokeMode === "local-forget"
  const pending = useRef<{ generation: number; controller: AbortController | null }>({ generation: 0, controller: null })
  useEffect(() => {
    setState(input.transport.state)
    setBusy(false)
    setError(null)
    setConfirmRevoke(false)
    const unsubscribe = input.transport.subscribe(next => {
      setState(next)
      const selected = confirmationSelection.current
      if (selected && (next.deviceId !== selected.deviceId || next.bridgeId !== selected.bridgeId)) {
        confirmationSelection.current = null
        setConfirmRevoke(false)
      }
      if (next.status === "revoked") {
        ++pending.current.generation
        pending.current.controller?.abort()
        setBusy(false)
        setConfirmRevoke(false)
      }
    })
    return () => {
      unsubscribe()
      ++pending.current.generation
      pending.current.controller?.abort()
    }
  }, [input.transport])

  async function connect(newPairing: boolean) {
    if (busy || state.status === "connected" || (!newPairing && state.status === "revoked")) return
    const generation = ++pending.current.generation
    const controller = new AbortController()
    pending.current.controller?.abort()
    pending.current.controller = controller
    setBusy(true)
    setError(null)
    setConfirmRevoke(false)
    try {
      const pairing = await (newPairing ? input.requestPairing() : input.loadSavedPairing())
      if (generation !== pending.current.generation || controller.signal.aborted) return
      if (!pairing) {
        setError(newPairing ? "browserRemote.pairingIncomplete" : "browserRemote.noSavedPairing")
        return
      }
      await input.transport.connect(pairing, { signal: controller.signal })
      // Successful connection belongs to the application/transport now. A
      // popup unmount may cancel an unfinished attempt, never that live channel.
      if (generation === pending.current.generation && !controller.signal.aborted && pending.current.controller === controller) {
        pending.current.controller = null
      }
    } catch {
      // Exception text may contain a credential or relay URL. It never enters the UI.
      if (generation === pending.current.generation) setError("browserRemote.connectFailed")
    } finally {
      if (generation === pending.current.generation) setBusy(false)
    }
  }

  function disconnect() {
    ++pending.current.generation
    pending.current.controller?.abort()
    setBusy(false)
    setError(null)
    setConfirmRevoke(false)
    input.transport.disconnect()
  }

  async function revoke() {
    if (!input.onRevokeBrowser || !confirmRevoke || busy || state.status !== "connected") return
    const selected = confirmationSelection.current
    if (localForget && (!selected || input.transport.state.deviceId !== selected.deviceId || input.transport.state.bridgeId !== selected.bridgeId)) {
      setConfirmRevoke(false)
      setError("browserRemote.forgetPcFailed")
      return
    }
    const generation = ++pending.current.generation
    setBusy(true)
    setError(null)
    try {
      await input.onRevokeBrowser()
      // Display revocation only from transport's state, never infer success from a callback.
      if (generation === pending.current.generation) setConfirmRevoke(false)
    } catch {
      if (generation === pending.current.generation) setError(localForget ? "browserRemote.forgetPcFailed" : "browserRemote.revokeFailed")
    } finally {
      if (generation === pending.current.generation) setBusy(false)
    }
  }

  const label = state.status === "connected" ? t("browserRemote.connected")
    : state.status === "connecting" ? state.deviceId ? t("browserRemote.reconnecting") : t("browserRemote.connecting")
    : state.status === "revoked" ? t("browserRemote.revoked")
    : state.status === "unavailable" ? t("browserRemote.unavailable") : t("browserRemote.disconnected")
  const pcName = state.bridgeId && input.pcIdentity?.bridgeId === state.bridgeId ? input.pcIdentity.name : null
  const active = state.status === "connected" || state.status === "connecting"
  return <div className={SETTINGS_PAGE_CLASS}>
    <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{t("browserRemote.connection")}</h2>
    <Card className="space-y-4">
      <p role="status" aria-live="polite">{label}</p>
      <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{pcName || t("browserRemote.pcIdentityUnavailable")}</p>
      {state.status === "revoked" ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("browserRemote.revokedHelp")}</p> : null}
      {error ? <Banner tone="danger">{t(error)}</Banner> : null}
      <div className="flex flex-wrap gap-2">
        {active || busy ? <Button type="button" variant="secondary" onClick={disconnect}>{t("browserRemote.disconnect")}</Button> : state.status !== "revoked" ?
          <Button type="button" variant="secondary" onClick={() => void connect(false)}>{t("browserRemote.connect")}</Button> : null}
        {!active && !busy ? <Button type="button" variant="secondary" onClick={() => void connect(true)}>{t("browserRemote.pairThisBrowser")}</Button> : null}
        {!busy && state.status === "connected" && input.onRevokeBrowser ? <Button type="button" variant="secondary" onClick={() => {
          if (localForget) {
            const live = input.transport.state
            if (!state.deviceId || !state.bridgeId || live.deviceId !== state.deviceId || live.bridgeId !== state.bridgeId) {
              setError("browserRemote.forgetPcFailed")
              return
            }
            confirmationSelection.current = { deviceId: state.deviceId, bridgeId: state.bridgeId }
          }
          setConfirmRevoke(true)
        }}>{t(localForget ? "browserRemote.forgetPc" : "browserRemote.revokeThisBrowser")}</Button> : null}
      </div>
      {confirmRevoke && state.status === "connected" ? <div className="space-y-2" role="group" aria-label={t(localForget ? "browserRemote.forgetPcConfirm" : "browserRemote.revokeThisBrowser")}>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t(localForget ? "browserRemote.forgetPcHelp" : "browserRemote.revokeHelp")}</p>
        {!busy ? <Button type="button" variant="secondary" onClick={() => void revoke()}>{t(localForget ? "browserRemote.forgetPcConfirm" : "browserRemote.revokeAccess")}</Button> : <span role="status">{t("studio.core.loading")}</span>}
        {!busy ? <Button type="button" variant="ghost" onClick={() => setConfirmRevoke(false)}>{t("common.cancel")}</Button> : null}
      </div> : null}
    </Card>
  </div>
}
