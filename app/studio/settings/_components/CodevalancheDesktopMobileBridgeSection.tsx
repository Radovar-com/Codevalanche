"use client"

import { isDeviceApproved, isCodevalancheDesktopMobileBridgeAccessResult, isDevicesRemoved, isDeviceRemoved, isDeviceRenamed, isDevicesListed } from "../../../../lib/desktop/host-contract/codevalancheDesktopHostMobileBridgeSchemas.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import Image from "next/image"
import QRCode from "qrcode"

import { Button } from "@/components/ui/button"
import {
  formatCodevalancheSettingsRelativeTime,
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization"
import { asCodevalancheSettingsTranslationKey as settingsKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import {
  CODEVALANCHE_MOBILE_BRIDGE_ERROR_REMEDY_KEYS as ERROR_REMEDY_KEYS,
  isCodevalancheMobileDeviceOnline,
  readCodevalancheDesktopMobileBridge as readMobileBridge,
  readCodevalancheMobileAccessPhase,
  readCodevalancheMobileBridgeErrorTechnicalDetail,
  readCodevalancheMobilePairingResult,
  readCodevalancheMobileTemporaryActivation,
  resolveCodevalancheMobileBridgeErrorKey,
  shouldShowCodevalancheMobilePairingIdentityRemedy,
  type CodevalancheMobileAccessPhase as AccessPhase,
  type CodevalancheMobileBridgeApi as MobileBridgeApi,
  type CodevalancheMobileBridgeDevice as BridgeDevice,
  type CodevalancheMobileBridgeState as MobileBridgeState,
  type CodevalancheMobileDeviceListResult as DeviceListResult,
  type CodevalancheMobilePairingResult as PairingResult,
} from "@/lib/desktop/codevalancheDesktopMobileBridge"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { CodevalancheMobileBridgeDeviceList } from "./CodevalancheMobileBridgeDeviceList"

type CodevalancheDesktopBridgeShell = {
  capabilities?: { mobileBridge?: unknown }
  mobileBridge?: Partial<MobileBridgeApi>
}

/**
 * A bridge error code → one plain sentence (audit B, D14). The mapping lives
 * beside the bridge contract so every surface uses the same words; no code is
 * ever printed.
 */
function describeBridgeError(
  code: string | null | undefined,
  context: Parameters<typeof resolveCodevalancheMobileBridgeErrorKey>[1],
): string {
  return settingsT(settingsKey(resolveCodevalancheMobileBridgeErrorKey(code, context)))
}

/**
 * #190: the same sentence, with the code and the names a technician needs (an
 * environment variable, a log line) behind a closed "Technical details" -- the
 * sentence used to tell a person to set a variable.
 */
function BridgeErrorText(input: {
  code: string | null | undefined
  context: Parameters<typeof resolveCodevalancheMobileBridgeErrorKey>[1]
}) {
  const detail = readCodevalancheMobileBridgeErrorTechnicalDetail(input.code)
  return (
    <>
      <span className="block">{describeBridgeError(input.code, input.context)}</span>
      {detail ? (
        <details className="mt-1" data-testid="codevalanche-mobile-bridge-error-details">
          <summary className="inline-flex min-h-6 cursor-pointer items-center">{settingsT("settings.common.details")}</summary>
          <span className="mt-1 block whitespace-pre-wrap break-words font-mono">{detail}</span>
        </details>
      ) : null}
    </>
  )
}

/**
 * The bridge publishes no host events, so every change — a phone finishing a
 * pairing, a starting bridge going ready — is only ever observed by asking
 * again. Transitions need short polls; a visible ready card also observes
 * presence, independently of unrelated parent renders.
 */
const BRIDGE_POLL_INTERVAL_MS = 5_000
const BRIDGE_PRESENCE_INTERVAL_MS = 15_000

function readCodevalancheDesktopShell(): CodevalancheDesktopBridgeShell | null {
  const desktop = (window as typeof window & {
    codevalancheDesktop?: CodevalancheDesktopBridgeShell
  }).codevalancheDesktop
  return desktop ?? null
}

function formatLastSeen(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return settingsT("settings.connections.never")
  return formatCodevalancheSettingsRelativeTime(timestamp)
}

/** mm:ss, assembled from digits only so no authored words leave this file. */
function formatPairingCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = String(totalSeconds % 60).padStart(2, "0")
  return String(minutes) + ":" + seconds
}

function resolveCodevalanchePairingOrigin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null
  try {
    const url = new URL(raw.trim())
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) return null
    return url.origin
  } catch {
    return null
  }
}

const CODEVALANCHE_PAIRING_ORIGIN = resolveCodevalanchePairingOrigin(
  process.env.NEXT_PUBLIC_CODEVALANCHE_PAIRING_ORIGIN,
)

function buildCodevalancheMobilePairingLink(payload: string): string {
  if (!CODEVALANCHE_PAIRING_ORIGIN) {
    return `codevalanchemobile://pair?payload=${encodeURIComponent(payload)}`
  }
  // The fragment reaches the app but never leaks the one-time code into the
  // configured fallback website's HTTP request logs.
  return `${CODEVALANCHE_PAIRING_ORIGIN}/pair#payload=${encodeURIComponent(payload)}`
}

export function CodevalancheDesktopMobileBridgeSection() {
  const [available, setAvailable] = useState(false)
  const [desktopPresent, setDesktopPresent] = useState(false)
  const [state, setState] = useState<MobileBridgeState | null>(null)
  const [devices, setDevices] = useState<BridgeDevice[]>([])
  const [pairing, setPairing] = useState<PairingResult | null>(null)
  const [pairingExpired, setPairingExpired] = useState(false)
  const [busy, setBusy] = useState(false)
  const [deviceError, setDeviceError] = useState<string | null>(null)
  const [deviceListError, setDeviceListError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [pairingQrDataUrl, setPairingQrDataUrl] = useState<string | null>(null)
  const [pairingRemainingMs, setPairingRemainingMs] = useState<number | null>(null)
  const [accessError, setAccessError] = useState<string | null>(null)
  const [temporaryRemainingMs, setTemporaryRemainingMs] = useState<number | null>(null)
  // The device ids that already existed when the open pairing code was minted.
  // Anything outside this set is the phone that just used the code.
  const pairedBeforePairingRef = useRef<Set<string> | null>(null)
  // Every state/list request owns one generation. A later request invalidates
  // every earlier response, so an old poll cannot overwrite a newer device
  // arrival or classify a pre-pairing device against the wrong snapshot.
  const requestGenerationRef = useRef(0)
  const pendingReadsRef = useRef(0)
  // User operations own busy independently from refresh/list generations.
  // Polls may supersede data, but cannot strand the button that opened them.
  const operationGenerationRef = useRef(0)

  const applyDeviceList = useCallback((listed: DeviceListResult, generation: number) => {
    if (generation !== requestGenerationRef.current) return null
    if (!isDevicesListed(listed)) {
      setDevices([])
      setDeviceListError(listed?.error || "device_list_failed")
      return null
    }
    const next = [...listed.devices]
    setDevices(next)
    setDeviceListError(null)
    const before = pairedBeforePairingRef.current
    if (before && next.some((device) => !before.has(device.deviceId))) {
      // The code is single-use: once a phone has spent it, the card is stale.
      pairedBeforePairingRef.current = null
      setPairing(null)
      setPairingExpired(false)
      // A phone arrived, so the activation is no longer a trial — the AUTHORITY
      // makes that decision durable and says so through `accessActivation`. This
      // card only stops showing the card for a spent code.
    }
    return next
  }, [])

  const refresh = useCallback(async (presenceOnly = false) => {
    const bridge = readMobileBridge()
    if (!bridge) return
    const generation = requestGenerationRef.current + 1
    requestGenerationRef.current = generation
    pendingReadsRef.current += 1
    try {
      const nextState = await bridge.getState()
      if (generation !== requestGenerationRef.current) return
      setState(nextState)
      if (typeof bridge.listDevices === "function" && (!presenceOnly || nextState.status === "ready" && nextState.accessEnabled !== false)) {
        applyDeviceList(await bridge.listDevices(), generation)
      }
    } catch {
      if (generation === requestGenerationRef.current) {
        setState({ ok: false, status: "error", error: "bridge_request_failed" })
      }
    } finally {
      pendingReadsRef.current -= 1
    }
  }, [applyDeviceList])

  useEffect(() => {
    setDesktopPresent(Boolean(readCodevalancheDesktopShell()))
    const bridge = readMobileBridge()
    setAvailable(Boolean(bridge))
    if (!bridge) return
    let active = true
    const generation = requestGenerationRef.current + 1
    requestGenerationRef.current = generation
    pendingReadsRef.current += 1
    void (async () => {
      try {
        const next = await bridge.getState()
        if (!active || generation !== requestGenerationRef.current) return
        setState(next)
        if (typeof bridge.listDevices === "function") {
          const listed = await bridge.listDevices()
          if (active) applyDeviceList(listed, generation)
        }
      } catch {
        if (active && generation === requestGenerationRef.current) {
          setState({ ok: false, status: "error", error: "bridge_request_failed" })
        }
      } finally {
        pendingReadsRef.current -= 1
      }
    })()
    return () => {
      active = false
      requestGenerationRef.current += 1
    }
  }, [applyDeviceList])

  useEffect(() => {
    let active = true
    const payload = pairing?.qrPayload
    if (!payload) {
      setPairingQrDataUrl(null)
      return () => { active = false }
    }
    const pairingLink = buildCodevalancheMobilePairingLink(payload)
    void QRCode.toDataURL(pairingLink, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 224,
      color: { dark: "#111111", light: "#ffffff" },
    }).then((dataUrl) => {
      if (active) setPairingQrDataUrl(dataUrl)
    }).catch(() => {
      if (active) setPairingQrDataUrl(null)
    })
    return () => { active = false }
  }, [pairing?.qrPayload])

  const pairingExpiresAt = pairing?.ok === true && typeof pairing.expiresAt === "number"
    ? pairing.expiresAt
    : null

  useEffect(() => {
    if (pairingExpiresAt === null) {
      setPairingRemainingMs(null)
      return
    }
    const tick = () => {
      const remaining = pairingExpiresAt - Date.now()
      setPairingRemainingMs(remaining)
      if (remaining > 0) return
      pairedBeforePairingRef.current = null
      setPairing(null)
      setPairingExpired(true)
    }
    tick()
    const timer = window.setInterval(tick, 1_000)
    return () => { window.clearInterval(timer) }
  }, [pairingExpiresAt])

  /**
   * A first activation that nobody used turns itself back off — IN THE
   * AUTHORITY, which is why there is no `disable` call here any more.
   *
   * This effect used to own the whole lifetime: a `temporaryActivationRef`
   * remembered that this visit had enabled access with nothing paired, and the
   * pairing countdown's expiry called `disable`. Closing Settings unmounted the
   * ref, the effect and the timer, so the trial simply never ended — the LAN
   * listener stayed up and the persisted decision stayed ON for a window nobody
   * was watching, which is the standing transport this section exists to remove.
   *
   * `accessActivation` is now the authority's own deadline. All this does is
   * count it down for the card and, once, ask for the state the authority left
   * behind when it passed.
   */
  const temporaryExpiresAt = readCodevalancheMobileTemporaryActivation(state)?.expiresAt ?? null

  useEffect(() => {
    if (temporaryExpiresAt === null) {
      setTemporaryRemainingMs(null)
      return
    }
    let asked = false
    const tick = () => {
      const remaining = temporaryExpiresAt - Date.now()
      setTemporaryRemainingMs(remaining)
      if (remaining > 0 || asked) return
      // The authority has already turned it off by now; read what it decided
      // instead of deciding anything here. Once — a card that kept asking would
      // be a poll against a settled state.
      asked = true
      void refresh()
    }
    tick()
    const timer = window.setInterval(tick, 1_000)
    return () => { window.clearInterval(timer) }
  }, [temporaryExpiresAt, refresh])

  const pairingOpen = pairing?.ok === true && Boolean(pairing.code)
  const bridgeStarting = state?.status === "starting" || state?.status === "stopping"
  const shouldPoll = pairingOpen || bridgeStarting

  useEffect(() => {
    if (!shouldPoll) return
    // Ș3: hidden, the pairing read waits and runs once on return.
    return startVisibleCompletionScheduledBrowserPoll(refresh, BRIDGE_POLL_INTERVAL_MS)
  }, [shouldPoll, refresh])

  const observeReadyPresence = state?.ok === true && state.status === "ready"
    && state.accessEnabled !== false && !pairingOpen && !busy
  useEffect(() => {
    if (!observeReadyPresence) return
    let active = true
    const observe = () => {
      if (!active || document.visibilityState === "hidden" || pendingReadsRef.current > 0) return
      void refresh(true)
    }
    const timer = window.setInterval(observe, BRIDGE_PRESENCE_INTERVAL_MS)
    document.addEventListener("visibilitychange", observe)
    return () => {
      active = false
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", observe)
    }
  }, [observeReadyPresence, refresh])

  if (!available) {
    // A web build has no desktop shell at all and this section does not belong
    // there. A desktop build without the capability DOES own the heading, so
    // it has to say why the body is empty instead of leaving a bare title.
    if (!desktopPresent) return null
    return (
      <section className={SETTINGS_GROUP_CLASS}>
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.connections.devicesThatCanControlThisPc")}</h3>
        <div className={SETTINGS_CARD_CLASS}>
          <p className="p-4 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.connections.mobileBridgeNotInThisBuild")}</p>
        </div>
      </section>
    )
  }

  const bridgeApi = readMobileBridge()
  const supportsAccessCommands = typeof bridgeApi?.enable === "function"
    && typeof bridgeApi.disable === "function"
  const phase: AccessPhase = readCodevalancheMobileAccessPhase(state, supportsAccessCommands)
  const accessOn = state?.accessEnabled === true
  const ready = state?.ok === true && state.status === "ready"
  // A LAN bridge with no device identity is running, but it cannot pair: there
  // would be nothing for the phone to pin. Say so instead of offering a button
  // that refuses.
  const pairingBlocked = state?.pairing === "requires_tls"
  // Access is on and the transport reports neither ready nor a failure.
  const bridgeStopped = accessOn && state?.status === "stopped"
  // Loopback is reachable by this computer and by nothing else, so a pairing
  // code minted against it can never be spent by a phone.
  const boundToLoopback = state?.boundHost === "127.0.0.1"
  const reachableEndpoints = state?.endpoints && state.endpoints.length > 0
    ? state.endpoints.join(", ")
    : null
  // The bridge may be up while the account it would speak for delegated it
  // nothing. Protected actions from the phone will be refused, and saying so
  // beats letting the owner discover it one 401 at a time.
  const delegationMissing = accessOn && state?.delegation === "unavailable"

  async function enableAccess() {
    const bridge = readMobileBridge()
    if (!bridge || typeof bridge.enable !== "function" || busy) return
    setBusy(true)
    setAccessError(null)
    try {
      const result = await bridge.enable()
      if (!isCodevalancheDesktopMobileBridgeAccessResult(result, true)) {
        setAccessError("access_change_failed")
      } else if (!result.ok) {
        setAccessError(result.error)
      }
      // Whether this was a trial is the AUTHORITY's answer, not this card's
      // guess: it counts the paired devices itself, gives a trial the pairing
      // window as a deadline and publishes both through `accessActivation`. The
      // refresh below is what brings that back.
    } catch {
      setAccessError("access_change_failed")
    } finally {
      setBusy(false)
    }
    await refresh()
  }

  async function disableAccess() {
    const bridge = readMobileBridge()
    if (!bridge || typeof bridge.disable !== "function" || busy) return
    setBusy(true)
    setAccessError(null)
    setPairing(null)
    setPairingExpired(false)
    pairedBeforePairingRef.current = null
    try {
      const result = await bridge.disable()
      if (!isCodevalancheDesktopMobileBridgeAccessResult(result, false)) {
        setAccessError("access_change_failed")
      } else if (!result.ok) {
        setAccessError(result.error)
      }
    } catch {
      setAccessError("access_change_failed")
    } finally {
      setBusy(false)
    }
    await refresh()
  }

  async function openPairing() {
    const bridge = readMobileBridge()
    if (!bridge || busy) return
    setBusy(true)
    setCopied(false)
    setPairingExpired(false)
    const operation = operationGenerationRef.current + 1
    operationGenerationRef.current = operation
    const generation = requestGenerationRef.current + 1
    requestGenerationRef.current = generation
    try {
      let snapshot = devices
      if (typeof bridge.listDevices === "function") {
        const listed = await bridge.listDevices()
        if (generation !== requestGenerationRef.current) return
        const fresh = applyDeviceList(listed, generation)
        if (!fresh) return
        snapshot = fresh
      }
      // Install the baseline BEFORE the host opens the single-use window. A
      // phone cannot spend a code against a snapshot that does not yet exist.
      pairedBeforePairingRef.current = new Set(snapshot.map((device) => device.deviceId))
      const result = readCodevalancheMobilePairingResult(await bridge.openPairing())
      if (generation !== requestGenerationRef.current) return
      setPairing(result)
      if (result.ok !== true) pairedBeforePairingRef.current = null
      const nextState = await bridge.getState()
      if (generation === requestGenerationRef.current) setState(nextState)
    } catch {
      if (generation === requestGenerationRef.current) {
        pairedBeforePairingRef.current = null
        setPairing({ ok: false, error: "bridge_request_failed" })
      }
    } finally {
      if (operation === operationGenerationRef.current) setBusy(false)
    }
  }

  async function revoke(deviceId: string) {
    const bridge = readMobileBridge()
    if (!bridge || typeof bridge.revokeDevice !== "function" || busy) return
    setBusy(true)
    setDeviceError(null)
    try {
      const result = await bridge.revokeDevice(deviceId)
      if (!isDeviceRemoved(result)) {
        setDeviceError(result.accessRevoked
          ? settingsT("settings.connections.error.tokenCleanupFailed")
          : describeBridgeError(result.error, "revoke"))
      }
    } catch {
      setDeviceError(describeBridgeError(null, "revoke"))
    } finally {
      setBusy(false)
    }
    // Outside the try: a refresh that fails after a revocation that SUCCEEDED
    // must not be reported as a failed revocation.
    await refresh()
  }

  /** Resolves to the sentence to show under the field, or null once saved. */
  async function rename(deviceId: string, name: string): Promise<string | null> {
    const bridge = readMobileBridge()
    if (!bridge || typeof bridge.renameDevice !== "function") return describeBridgeError(null, "rename")
    let answer: string | null
    try {
      const result = await bridge.renameDevice(deviceId, name)
      answer = isDeviceRenamed(result) ? null : describeBridgeError(result?.error, "rename")
    } catch {
      answer = describeBridgeError(null, "rename")
    }
    await refresh()
    return answer
  }

  /** "Allow" on a waiting PC; "Refuse" is `revoke`. */
  async function approve(deviceId: string) {
    const bridge = readMobileBridge()
    if (!bridge || typeof bridge.approveDevice !== "function" || busy) return
    setBusy(true)
    setDeviceError(null)
    try {
      const result = await bridge.approveDevice(deviceId)
      if (!isDeviceApproved(result)) setDeviceError(describeBridgeError(result.error, "approve"))
    } catch {
      setDeviceError(describeBridgeError(null, "approve"))
    } finally {
      setBusy(false)
    }
    await refresh()
  }

  async function revokeAll() {
    const bridge = readMobileBridge()
    if (!bridge || typeof bridge.revokeAllDevices !== "function" || busy) return
    setBusy(true)
    setDeviceError(null)
    try {
      const result = await bridge.revokeAllDevices()
      if (!isDevicesRemoved(result)) setDeviceError(describeBridgeError(result.error, "revoke-all"))
    } catch {
      setDeviceError(describeBridgeError(null, "revoke-all"))
    } finally {
      setBusy(false)
    }
    await refresh()
  }

  async function copyQrPayload() {
    if (!pairing?.qrPayload) return
    try {
      await navigator.clipboard.writeText(buildCodevalancheMobilePairingLink(pairing.qrPayload))
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <section className={SETTINGS_GROUP_CLASS}>
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.connections.devicesThatCanControlThisPc")}</h3>
      <div className={SETTINGS_CARD_CLASS}><div className="p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className={SETTINGS_ROW_LABEL_CLASS}>
              {phase === "disabled"
                ? settingsT("settings.connections.accessOffTitle")
                : settingsT("settings.connections.authorizedDeviceAccess")}
            </div>
            {/* One line (owner, 12 Oct 2026), and it is the one that matters where the
                decision is made. It says "from any network" only while the host
                reports the encrypted relay actually connected (`lan_relay`);
                otherwise the transport is the LAN and nothing else. */}
            <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
              {settingsT(state?.transport === "lan_relay"
                ? "settings.connections.accessThroughRelay"
                : "settings.connections.accessLocalNetworkOnly")}
            </p>
          </div>
          {/* One decision button, and it changes meaning with the decision —
              never both an "off" affordance and an "add device" one at once. */}
          {supportsAccessCommands && phase === "disabled" ? (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void enableAccess()}>
              {busy
                ? settingsT("settings.connections.working")
                : settingsT("settings.connections.connectPhone")}
            </Button>
          ) : (
            <div className="flex shrink-0 flex-col items-end gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={!ready || busy || pairingBlocked}
                onClick={() => void openPairing()}
              >
                {busy ? settingsT("settings.connections.working") : settingsT("settings.connections.addDevice")}
              </Button>
              {supportsAccessCommands ? (
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void disableAccess()}>
                  {settingsT("settings.connections.turnOffAccess")}
                </Button>
              ) : null}
            </div>
          )}
        </div>

        {phase === "preparing" ? (
          <p className="mt-3 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.connections.accessPreparing")}
          </p>
        ) : null}

        {phase === "waiting-for-phone" ? (
          <p className="mt-3 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.connections.accessWaitingForPhone")}
          </p>
        ) : null}

        {/*
          The authority's trial deadline, reflected. Shown only while it says the
          standing decision IS a trial, so an owner who revoked their last phone
          — access on, nothing paired, decision durable — is never told their
          access is about to lapse.
        */}
        {temporaryRemainingMs !== null && temporaryRemainingMs > 0 ? (
          <p
            className="mt-3 text-platform-caption text-[var(--cv-fg-muted)]"
            data-testid="codevalanche-mobile-bridge-temporary-access"
          >
            {settingsT("settings.connections.temporaryAccessEndsIn", {
              time: formatPairingCountdown(temporaryRemainingMs),
            })}
          </p>
        ) : null}

        {delegationMissing ? (
          <p className="mt-3 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.connections.delegationUnavailable")}
          </p>
        ) : null}

        {accessError ? (
          <div className="mt-2 text-platform-caption text-[var(--cv-danger)]">
            <BridgeErrorText code={accessError} context="access" />
          </div>
        ) : null}

        {pairing?.ok && pairing.code ? (
          <div className="mt-4 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface-raised)] p-4">
            <div className="text-platform-caption uppercase tracking-[0.14em] text-[var(--cv-fg-muted)]">{settingsT("settings.connections.addADevice")}</div>
            <div className="mt-1 text-platform-caption font-semibold text-[var(--cv-fg)]">
              {settingsT("settings.connections.scanThisOneTimeQrCodeWithCodevalanche")}</div>
            <div className="mt-1 font-mono text-2xl font-semibold tracking-[0.22em] text-[var(--cv-fg)]">
              {pairing.code}
            </div>
            <div className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.connections.validFor5MinutesAndOneUse")}</div>
            {pairingRemainingMs !== null ? (
              <div className="mt-1 text-platform-caption font-semibold text-[var(--cv-fg-secondary)]">
                {settingsT("settings.connections.codeExpiresIn", { time: formatPairingCountdown(pairingRemainingMs) })}</div>
            ) : null}
            {pairing.qrPayload ? (
              <div className="mt-3 border-t border-[var(--cv-border-subtle)] pt-3">
                <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
                  {pairingQrDataUrl ? (
                    <Image
                      src={pairingQrDataUrl}
                      alt={settingsT("settings.connections.scanToAddThisDeviceToCodevalanche")}
                      width={224}
                      height={224}
                      unoptimized
                      className="rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-white p-2"
                    />
                  ) : (
                    <div className="flex h-56 w-[calc(var(--cv-u)*224)] items-center justify-center rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-white p-4 text-center text-platform-caption text-[var(--cv-fg-muted)]">
                      {settingsT("settings.connections.qrPreviewUnavailableUseThePairingLinkInstead")}</div>
                  )}
                  <Button type="button" variant="outline" size="sm" onClick={() => void copyQrPayload()}>
                    {copied ? settingsT("settings.connections.copied") : settingsT("settings.connections.copyPairingLink")}
                  </Button>
                </div>
                <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">
                  {CODEVALANCHE_PAIRING_ORIGIN
                    ? settingsT("settings.connections.ifCodevalancheMobileIsNotInstalledTheConfigured")
                    : settingsT("settings.connections.thisLinkOpensTheInstalledCodevalancheMobileApp")}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}

        {pairingExpired ? (
          <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.connections.pairingCodeExpired")}</p>
        ) : null}

        <CodevalancheMobileBridgeDeviceList
          devices={devices}
          isOnline={(device) => isCodevalancheMobileDeviceOnline(device, state, Date.now())}
          formatLastSeen={formatLastSeen}
          busy={busy}
          onRename={typeof bridgeApi?.renameDevice === "function" ? rename : null}
          onRevoke={(deviceId) => void revoke(deviceId)}
          onApprove={typeof bridgeApi?.approveDevice === "function" ? (deviceId) => void approve(deviceId) : null}
          onRevokeAll={typeof bridgeApi?.revokeAllDevices === "function" ? () => void revokeAll() : null}
        />

        {deviceListError ? (
          <div className="mt-2 text-platform-caption text-[var(--cv-danger)]">
            <BridgeErrorText code={deviceListError} context="list" /></div>
        ) : null}

        {deviceError ? (
          <p className="mt-2 text-platform-caption text-[var(--cv-danger)]">{deviceError}</p>
        ) : null}

        {/* A disabled bridge is not a broken one: it gets no failure line and
            no remedy. The decision button above is the whole story there. */}
        {!ready && phase !== "disabled" ? (
          <div className="mt-4 space-y-2">
            {bridgeStarting ? (
              <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                {settingsT("settings.connections.bridgeStarting")}</p>
            ) : bridgeStopped ? (
              <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                {settingsT("settings.connections.bridgeNotRunning")}</p>
            ) : (
              <>
                <p className="text-platform-caption text-[var(--cv-danger)]">
                  {phase === "blocked"
                    ? settingsT("settings.connections.accessBlocked")
                    : `${settingsT("settings.connections.mobileBridgeUnavailable")}.`}
                </p>
                {/* The code itself never reaches the screen (D14); the sentence
                    for it does. */}
                {state?.error ? (
                  <div className="text-platform-caption text-[var(--cv-fg-muted)]">
                    <BridgeErrorText code={state.error} context="bridge" />
                  </div>
                ) : null}
              </>
            )}
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void refresh()}>
              {settingsT("common.refresh")}
            </Button>
          </div>
        ) : !ready ? null : (
          <div className="mt-4 space-y-1">
            <p className="text-platform-caption text-[var(--cv-fg-muted)]">
              {settingsT("settings.connections.pairedDeviceCount", { count: state.deviceCount ?? 0 })}
            </p>
            {boundToLoopback ? (
              <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                {settingsT("settings.connections.boundToThisComputerOnly")}</p>
            ) : reachableEndpoints ? (
              <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                {settingsT("settings.connections.reachableAt", { addresses: reachableEndpoints })}</p>
            ) : null}
          </div>
        )}
        {/* Only meaningful for a bridge that is UP and still cannot pair: the
            shell reports `requires_tls` for every other state too, including
            the seconds of a normal start, which is when this "reinstall"
            advice used to flash (D15). */}
        {shouldShowCodevalancheMobilePairingIdentityRemedy(state) ? (
          <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-mobile-bridge-identity-remedy">
            {settingsT(settingsKey(ERROR_REMEDY_KEYS.lan_pairing_requires_tls!))}
          </p>
        ) : null}

        {pairing?.ok === false ? (
          <div className="mt-2 text-platform-caption text-[var(--cv-danger)]">
            <BridgeErrorText code={pairing.error} context="pairing" />
          </div>
        ) : null}
      </div></div>
    </section>
  )
}
