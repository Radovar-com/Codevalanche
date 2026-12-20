"use client"

import {Button} from "@/components/ui/button"
import { BrowserRemoteError } from "../../lib/browser-remote/browserRemoteErrors.mjs"
import {Textarea} from "@/components/ui/textarea"
import {Spinner} from "@/components/ui/spinner"
import {Card} from "@/components/ui/card"
import {Banner} from "@/components/ui/banner"
import {formatCodevalancheVisibleFailureSentence} from "@/lib/agent/codevalancheUserFacingFailure"

import { FullscreenLayer } from "@/components/ui/dialog"

import { DialogSurface } from "@/components/ui/dialog"

import { createRoot, type Root } from "react-dom/client"
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { GlobalProviders } from "../_components/GlobalProviders"
import { ThemeProvider } from "../../lib/theme-provider"
import { BrowserRemoteStudio, type BrowserRemoteStudioProps } from "./_components/BrowserRemoteStudio"
import { BrowserRemoteConnectionPanel } from "./_components/BrowserRemoteConnectionPanel"
import { createBrowserRemoteTransport, pairBrowserRemote } from "../../lib/browser-remote/browserRemoteTransport.ts"
import { BrowserRemotePairingStore, forgetBrowserRemotePc } from "../../lib/browser-remote/browserRemotePairingStore.ts"
import { parseBrowserRemotePairingEnvelope } from "../../lib/browser-remote/browserRemoteCrypto.ts"
import { loadBrowserRemoteConfig } from "../../lib/browser-remote/browserRemoteConfig.mjs"
import type { BrowserRemotePairing } from "../../lib/browser-remote/browserRemoteTransportContracts.ts"

import { useCodevalancheLocalization, installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "../../lib/localization/codevalancheLocalizationRuntime.ts"
import { createBrowserRemoteViewerPreferencesStore } from "../../lib/browser-remote/browserRemoteViewerPreferences.ts"
import { restoreBrowserRemotePairingFocus } from "../../lib/browser-remote/browserRemotePairingFocus.ts"

type PublicConfig = Awaited<ReturnType<typeof loadBrowserRemoteConfig>>
export function mountBrowserRemoteStudio(element: HTMLElement, options: BrowserRemoteStudioProps): { root: Root; dispose(): void } {
  const root = createRoot(element)
  root.render(<ThemeProvider><GlobalProviders><BrowserRemoteStudio {...options} /></GlobalProviders></ThemeProvider>)
  return { root, dispose: () => { root.unmount(); options.transport.disconnect() } }
}

export function BrowserRemoteApplication(input: { renderNavigationBoundary?: BrowserRemoteStudioProps["renderNavigationBoundary"] }) {
  const [localeReady, setLocaleReady] = useState(false)
  useEffect(() => {
    let active = true
    const viewer = createBrowserRemoteViewerPreferencesStore(window.localStorage)
    const restore = installCodevalancheLocalizationSource(async () => {
      const snapshot = viewer.getSnapshot()
      return { settings: snapshot.localization, writable: snapshot.writable }
    })
    void refreshCodevalancheLocalization().finally(() => { if (active) setLocaleReady(true) })
    // Child Studio restores its nested source first during unmount.
    return () => { active = false; queueMicrotask(restore) }
  }, [])
  return localeReady ? <BrowserRemoteApplicationContent {...input} /> : null
}

function BrowserRemoteApplicationContent(input: { renderNavigationBoundary?: BrowserRemoteStudioProps["renderNavigationBoundary"] }) {
  const { translator } = useCodevalancheLocalization()
  const t: typeof translator.t = (key, values) => formatCodevalancheVisibleFailureSentence(translator.t(key, values), () => translator.t("common.tryAgain"))
  const [config, setConfig] = useState<PublicConfig | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void loadBrowserRemoteConfig({ fetchImplementation: window.fetch.bind(window), viewerOrigin: window.location.origin })
      .then(value => { if (!controller.signal.aborted) setConfig(value) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [])
  if (error) return <SetupSurface>{t("browserRemote.configError")}</SetupSurface>
  if (!config) return <SetupSurface>{t("browserRemote.configReading")}</SetupSurface>
  if (config.setupRequired) return <SetupSurface>{t("browserRemote.configRequired")}</SetupSurface>
  return <ConnectedBrowserApplication config={config} renderNavigationBoundary={input.renderNavigationBoundary} />
}

function ConnectedBrowserApplication(input: { config: PublicConfig; renderNavigationBoundary?: BrowserRemoteStudioProps["renderNavigationBoundary"] }) {
  const { translator } = useCodevalancheLocalization()
  const t: typeof translator.t = (key, values) => formatCodevalancheVisibleFailureSentence(translator.t(key, values), () => translator.t("common.tryAgain"))
  const [vault] = useState(() => new BrowserRemotePairingStore())
  const [transport] = useState(() => createBrowserRemoteTransport({ pairingStore: vault }))
  const [pairingOpen, setPairingOpen] = useState(false)
  const [pairingText, setPairingText] = useState("")
  const [pairingError, setPairingError] = useState(false)
  const [pairingBusy, setPairingBusy] = useState(false)
  const waiter = useRef<((pairing: BrowserRemotePairing | null) => void) | null>(null)
  const pairingController = useRef<AbortController | null>(null)
  const resumeGeneration = useRef(0)
  const resumeController = useRef<AbortController | null>(null)
  const pairingOpener = useRef<HTMLElement | null>(null)
  const pairingOpenerScope = useRef<HTMLElement | null>(null)
  const pairingOpenRef = useRef(pairingOpen)
  const pairingFocusTranslator = useRef(t)
  const restoreFocusFrame = useRef<number | null>(null)
  pairingOpenRef.current = pairingOpen
  pairingFocusTranslator.current = t
  const allowed = (url: string) => {
    const relay = new URL(url)
    if (relay.protocol !== "wss:") throw new BrowserRemoteError("browser_remote_relay_unconfigured")
    relay.protocol = "https:"
    if (relay.origin !== new URL(input.config.relayBaseUrl!).origin) throw new BrowserRemoteError("browser_remote_relay_unconfigured")
  }
  const savedPairing = async () => {
    const pairing = await vault.load()
    if (pairing) allowed(pairing.relay.url)
    return pairing
  }
  useEffect(() => {
    const controller = new AbortController()
    const generation = ++resumeGeneration.current
    resumeController.current = controller
    // Resume only the channel. The entry has no saved POST queue to replay.
    void savedPairing().then(pairing => { if (pairing && generation === resumeGeneration.current && !controller.signal.aborted) return transport.connect(pairing, { signal: controller.signal }) }).catch(() => {}).finally(() => {
      if (resumeController.current === controller) resumeController.current = null
    })
    return () => {
      ++resumeGeneration.current
      controller.abort(); pairingController.current?.abort(); waiter.current?.(null); waiter.current = null
      transport.disconnect(); void vault.close()
    }
  }, [transport, vault])
  const requestPairing = () => new Promise<BrowserRemotePairing | null>(resolve => {
    if (!pairingOpen) {
      pairingOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      pairingOpenerScope.current = pairingOpener.current?.closest<HTMLElement>('[role="dialog"]') ?? null
    }
    waiter.current?.(null); waiter.current = resolve; setPairingText(""); setPairingError(false); setPairingOpen(true)
  })
  const closePairing = () => { pairingController.current?.abort(); setPairingOpen(false); setPairingText(""); waiter.current?.(null); waiter.current = null }
  useEffect(() => {
    if (!pairingOpen) return
    if (restoreFocusFrame.current !== null) cancelAnimationFrame(restoreFocusFrame.current)
    return () => {
      // The pending caller settles its busy state in a microtask. Restore on
      // the next frame so the actual replacement opener is available again.
      restoreFocusFrame.current = requestAnimationFrame(() => {
        restoreFocusFrame.current = null
        if (pairingOpenRef.current) return
        restoreBrowserRemotePairingFocus({ opener: pairingOpener.current, scope: pairingOpenerScope.current, document,
          pairLabel: pairingFocusTranslator.current("browserRemote.pairThisBrowser"),
          connectionLabel: pairingFocusTranslator.current("browserRemote.connection") })
      })
    }
  }, [pairingOpen])
  const completePairing = async () => {
    if (pairingBusy) return
    setPairingBusy(true); setPairingError(false)
    const raw = pairingText
    setPairingText("")
    const controller = new AbortController(); pairingController.current = controller
    try {
      allowed(parseBrowserRemotePairingEnvelope(raw).relay.url)
      const pairing = await pairBrowserRemote(raw, t("browserRemote.deviceLabel"), { pairingStore: vault, signal: controller.signal })
      if (controller.signal.aborted) return
      setPairingOpen(false); waiter.current?.(pairing); waiter.current = null
    } catch { if (!controller.signal.aborted) setPairingError(true) }
    finally { setPairingBusy(false) }
  }
  const connectionPanel: BrowserRemoteStudioProps["connectionPanel"] = identity => {
    const { deviceId, bridgeId } = transport.state
    const forgetSelectedPc = async () => {
      if (!deviceId || !bridgeId || transport.state.deviceId !== deviceId || transport.state.bridgeId !== bridgeId) throw Error("browser_remote_forget_selection_changed")
      ++resumeGeneration.current
      resumeController.current?.abort(); resumeController.current = null
      closePairing()
      await forgetBrowserRemotePc({ transport, vault, storage: window.localStorage, deviceId, bridgeId })
    }
    return <BrowserRemoteConnectionPanel transport={transport} revokeMode="local-forget" onRevokeBrowser={forgetSelectedPc}
      pcIdentity={identity ? { name: identity.displayName, bridgeId: identity.bridgeId } : null} loadSavedPairing={savedPairing} requestPairing={requestPairing} />
  }
  return <>
    <BrowserRemoteStudio transport={transport} connectionPanel={connectionPanel} renderNavigationBoundary={input.renderNavigationBoundary} />
    {pairingOpen ? <DialogSurface onClose={closePairing}><FullscreenLayer tabIndex={-1} className="z-[90] grid place-items-center bg-black/35 p-6" aria-label={t("browserRemote.pairThisBrowser")}>
      <Card asChild padding="lg"><form className="w-full max-w-xl space-y-4" onSubmit={event => { event.preventDefault(); void completePairing() }}>
        <label className="block">{t("browserRemote.pairingData")}<Textarea readOnly={pairingBusy} value={pairingText} onChange={event => setPairingText(event.target.value)} autoComplete="off" spellCheck={false} className="mt-2 h-36" /></label>
        <p>{t("browserRemote.pairingApprove")}</p>
        {pairingError ? <Banner tone="danger">{t("browserRemote.pairingFailed")}</Banner> : null}
        <div className="flex gap-3">{pairingBusy ? <span role="status" className="inline-flex items-center gap-2"><Spinner size="sm"/>{t("studio.core.loading")}</span> : pairingText.trim() ? <Button type="submit">{t("browserRemote.pairBrowser")}</Button> : null}<Button type="button" variant="outline" onClick={closePairing}>{t("common.cancel")}</Button></div>
      </form></Card>
    </FullscreenLayer></DialogSurface> : null}
  </>
}

function SetupSurface(input: { children: ReactNode }) {
  return <main className="grid min-h-screen place-items-center bg-[var(--cv-bg)] p-6 text-[var(--cv-fg)]"><Banner tone="info" role="status" className="max-w-xl">{input.children}</Banner></main>
}

// Standalone packaging starts this real entry. Next's page imports the same
// application without mounting a second root inside its own renderer.
if (typeof document !== "undefined") {
  const element = document.getElementById("root")
  if (element && !element.dataset.browserRemoteMounted) {
    element.dataset.browserRemoteMounted = "true"
    createRoot(element).render(<ThemeProvider><GlobalProviders><Suspense fallback={null}><BrowserRemoteApplication /></Suspense></GlobalProviders></ThemeProvider>)
  }
}
