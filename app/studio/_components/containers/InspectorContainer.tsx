"use client"

import { cropCodevalancheAnnotationRealPicture } from "@/lib/codevalanche/workspace/workspacePreviewAnnotationRealCrop.ts"
import { requestCodevalancheStudioBrowserAnnotate } from "../codevalancheStudioBrowserAnnotateShortcut.ts"
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react"
import type { Dispatch, RefObject } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import {
  CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY,
  buildCodevalanchePreviewAnnotationSessionKey,
  isCodevalanchePreviewInspectorFrameMessage,
  isCodevalancheOwnFrameMessageEvent,
  resolveCodevalancheAnnotationPageScope,
  type CodevalanchePreviewInspectorElementEvidence,
  type CodevalanchePreviewInspectorFrameMessage,
  type CodevalanchePreviewInspectorHostMessage,
  type CodevalanchePreviewInspectorSourceLocation,
} from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import {
  buildCodevalanchePreviewInspectorHostMessageScript,
  buildCodevalanchePreviewInspectorOverlayScript,
} from "@/lib/codevalanche/workspace/workspacePreviewInspector.ts"
import {
  CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT,
  buildCodevalanchePreviewAnnotationChip,
  buildCodevalanchePreviewAnnotationChipMarkers,
  isSameCodevalanchePreviewAnnotationChipTarget,
  resolveCodevalanchePreviewAnnotationPageUrl,
} from "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import { resolveCodevalancheVerifiedPreviewSource } from "@/lib/codevalanche/workspace/visual/sourceBinding.ts"
import type {
  CodevalancheDesktopHostUserBrowserEvent,
  CodevalancheDesktopHostUserBrowserLifecycleResult,
} from "@/lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts"
import { useCodevalancheDesktopBrowserSettings } from "@/app/studio/_components/useCodevalancheDesktopBrowserSettings"
import {
  StudioAnnotationChipsContext,
  type StudioAnnotationChipPatch,
} from "@/app/studio/_components/containers/useStudioAnnotationChips.ts"
import type { CodevalancheWorkspacePreviewSession } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type {
  StudioAction,
  StudioInspectorState,
} from "@/app/studio/_state/studioReducer"
import { CodevalancheStudioAnnotationNoteCard } from "../CodevalancheStudioAnnotationNoteCard"
import { useStudioAnnotationNote } from "./useStudioAnnotationNote.ts"
import { useStudioAnnotationPagePointer } from "./useStudioAnnotationPagePointer.ts"
import { requestCodevalancheWorkspace } from "../codevalancheStudioWorkspaceRequest.ts"

/**
 * The road to a native browser tab. The preview iframe gets the overlay from
 * the proxy and talks by `postMessage`; a native tab is a child webview the
 * shell evaluates the overlay in (`userBrowser.evalScript`), and the overlay
 * answers through the user-browser event channel as `inspector` frames. The
 * frames themselves - selection, evidence, screenshot crop - are identical.
 */
type InspectorContainerNativeTransport = {
  tabId: string
  recheckScope?: string
  url: string
  evalScript: (tabId: string, script: string) => Promise<CodevalancheDesktopHostUserBrowserLifecycleResult>
  onUserBrowserEvent: (listener: (event: CodevalancheDesktopHostUserBrowserEvent) => void) => () => void
  /**
   * Which document of each tab the overlay was evaluated into, owned by the
   * Browser panel (D2). The container is keyed per tab and unmounts on every
   * tab switch; the record has to outlive it, or a tab left while annotating
   * keeps its page captured - links dead, outlines drawn - because the next
   * container never installed that page and would not talk to it.
   */
  overlayInstalls?: Map<string, string>
  /**
   * Annotation wave 1: the shell's picture of this tab as it is on screen (a
   * PNG data URL), or null. Absent on a shell that cannot picture its tabs:
   * the page then draws the chip's picture itself, as before.
   */
  capture?: (() => Promise<string | null>) | null
}

export type InspectorContainerProps = {
  state: StudioInspectorState
  dispatch: Dispatch<StudioAction>
  previewIframeRef: RefObject<HTMLIFrameElement | null>
  session: CodevalancheWorkspacePreviewSession | null
  /** Present for a native tab; absent for the workspace preview's iframe. */
  nativeTransport?: InspectorContainerNativeTransport | null
  /** Present only for a local native page whose diagnostics the host displays. */
  onPreviewDiagnostic?: (message: Extract<CodevalanchePreviewInspectorFrameMessage, { type: "preview_diagnostic" | "runtime_error" }>) => void
  /** The workspace a source path is checked against before the agent is told about it. */
  annotationWorkspaceId?: string | null
  /**
   * Launch key of the preview the host is actually showing. The Browser panel
   * passes the authoritative workspace preview session, which can differ from
   * the frame session while the user is browsing elsewhere; the preview
   * workspace renders that same session, so deriving it there is equivalent.
   */
  annotationPreviewKey?: string | null
  /**
   * False while this surface is not the one on screen - the preview tab stays
   * mounted behind a native tab. Its overlay is switched off, so two surfaces
   * never answer the same pick.
   */
  surfaceActive?: boolean
  /** The scale the host draws the page frame at (the preview tab's Fit); 1 when absent. */
  frameScale?: number
  refreshKey: number
  previewInspectorEnabled: boolean
}

/**
 * How long a pick waits for the page to render its crop before the chip goes
 * without a picture. The page answers in well under a second; a page that
 * cannot answer (it navigated, or the tab closed) must not leave a request open.
 */
const PREVIEW_ANNOTATION_CROP_DEADLINE_MS = 4_000
// Annotation wave 1: how long a page may take to take its marks off the screen before the picture is taken anyway.
const PREVIEW_ANNOTATION_QUIET_DEADLINE_MS = 250

/**
 * ANNOTATE MODE, WITHOUT A SURFACE OF ITS OWN.
 *
 * The container switches the page's overlay on and off, and turns each click
 * the overlay reports into a chip in the chat composer (through
 * `StudioAnnotationChipsContext`): the element's label now, its cropped
 * picture and a source file known to exist as soon as they arrive. The page
 * shows a number on each element that is still a chip; a chip removed or sent
 * takes its number with it. Nothing docks above the page, so it never moves
 * under the pointer; on the project's own pages a small note opens beside the
 * element (`CodevalancheStudioAnnotationNoteCard`), drawn by this window.
 *
 * RETIRED HERE (2026-09-25, owner decision "annotate works like Claude"): the
 * Browser panel's annotation mini composer ("Describe the change…", +, send)
 * and the persistent "Pins (N)" panel with its per-pin check / redo / delete,
 * both docked at the top of the Browser panel, and the pin ledger behind them.
 */
export function InspectorContainer(input: InspectorContainerProps) {
  const chipSink = useContext(StudioAnnotationChipsContext)
  const browserSettings = useCodevalancheDesktopBrowserSettings()
  const activePreviewKey = input.annotationPreviewKey === undefined
    ? buildCodevalanchePreviewAnnotationSessionKey(input.session)
    : input.annotationPreviewKey
  const nativeTabId = input.nativeTransport?.tabId ?? null
  const nativeUrl = input.nativeTransport?.url ?? null
  const nativeEvalScript = input.nativeTransport?.evalScript ?? null
  const nativeSubscribe = input.nativeTransport?.onUserBrowserEvent ?? null
  const nativeCapture = input.nativeTransport?.capture ?? null
  const docked = nativeTabId !== null && nativeEvalScript !== null
  // The page the overlay talks to: the preview session's URL, or the native
  // tab's. A change means a new document, and the selection state with it.
  const pageUrl = docked ? nativeUrl : (input.session?.url ?? null)
  // Annotation wave 1: beside an element of the project's own pages a note
  // opens; on an outside site the pick hands the keyboard to the composer.
  const notesAllowed = Boolean(input.annotationWorkspaceId && pageUrl) && resolveCodevalancheAnnotationPageScope(pageUrl) === "workspace"
  // Which native document the overlay was last evaluated into. A navigation
  // (URL or load epoch) makes it a different document and the overlay must
  // be installed again before it can hear anything.
  const nativePageIdentity = docked ? `${nativeTabId}|${nativeUrl}|${input.refreshKey}` : null
  // The panel's record when it passes one (it outlives this container); a
  // host without one (the legacy preview workspace) keeps its own.
  const ownOverlayInstallsRef = useRef<Map<string, string>>(new Map())
  const overlayInstalls = input.nativeTransport?.overlayInstalls ?? ownOverlayInstallsRef.current
  const pendingNativeInstallsRef = useRef(new Map<symbol, string>())
  const nativeLifecycleRef = useRef({ active: true, identity: nativePageIdentity })
  nativeLifecycleRef.current.identity = nativePageIdentity
  const surfaceActive = input.surfaceActive ?? true
  const overlayEnabled = input.previewInspectorEnabled && input.state.mode !== null && surfaceActive
  const observeDiagnostics = input.previewInspectorEnabled && surfaceActive && Boolean(input.onPreviewDiagnostic)
  // Report 17: the overlay holds its hover label to the host's UI size.
  const frameScale = input.frameScale && input.frameScale > 0 ? input.frameScale : 1
  // A crop is asked of each pick unless screenshots are "never"; the page is
  // told, so it freezes the crop the moment the element is picked.
  // A tab the shell can picture is cut from that picture instead (annotation
  // wave 1): the page then does not copy itself on every pick.
  const cropsOnPick = browserSettings?.annotationScreenshots !== "never" && !nativeCapture

  /**
   * One host message, on whichever road the page is reachable by. Returns
   * whether it was sent, so a request that expects an answer does not wait
   * for a page that was never reached.
   *
   * For a native tab the overlay rides along with every message: it is
   * idempotent page script, so a page that navigated since the last message
   * simply gets it back. A local page may also observe diagnostics with the
   * overlay disabled; other pages are installed only when annotated.
   */
  const sendHostMessage = useCallback((message: CodevalanchePreviewInspectorHostMessage): boolean => {
    if (nativeTabId && nativeEvalScript && nativePageIdentity) {
      const installed = overlayInstalls.get(nativeTabId) === nativePageIdentity
      const enabling = message.type === "set_enabled" && message.enabled
      const observing = observeDiagnostics && message.type === "set_enabled"
      if (!installed && !enabling && !observing) return false
      const pending = pendingNativeInstallsRef.current
      const ticket = Symbol()
      pending.set(ticket, nativeTabId)
      const guardedObservation = observeDiagnostics && !overlayEnabled
      const command = [buildCodevalanchePreviewInspectorOverlayScript(), buildCodevalanchePreviewInspectorHostMessageScript(message)].join("\n")
      const script = guardedObservation
        ? "(() => { if (window.location.href !== " + JSON.stringify(new URL(nativeUrl!).href) + ") return;\n" + command + "\n})();"
        : command
      const acknowledge = (ok: boolean) => {
        pending.delete(ticket)
        if (!nativeLifecycleRef.current.active || nativeLifecycleRef.current.identity !== nativePageIdentity) return
        // A guarded observer may deliberately skip a redirected document.
        // A failed later host message cannot undo an acknowledged install.
        if (ok && !guardedObservation) {
          overlayInstalls.set(nativeTabId, nativePageIdentity)
          if (!installed && enabling) {
            void nativeEvalScript(nativeTabId, buildCodevalanchePreviewInspectorHostMessageScript(latestHostStateRef.current.buildSetPinsMessage())).catch(() => undefined)
          }
        }
      }
      void nativeEvalScript(nativeTabId, script).then((result) => acknowledge(result.ok), () => acknowledge(false))
      return true
    }
    return postPreviewInspectorHostMessage(input.previewIframeRef.current, message)
  }, [input.previewIframeRef, nativeEvalScript, nativePageIdentity, nativeTabId, nativeUrl, observeDiagnostics, overlayEnabled, overlayInstalls])

  // Leaving a native tab switches its page off (D2). The overlay swallows every
  // press while enabled, so a tab left in annotate mode - a tab switch, "+", or
  // turning annotate off on another tab - kept its links dead until it
  // reloaded. Only a page this panel installed the overlay in is spoken to.
  useEffect(() => {
    if (!nativeTabId || !nativeEvalScript) return
    const tabId = nativeTabId
    const evalScript = nativeEvalScript
    const installs = overlayInstalls
    const pending = pendingNativeInstallsRef.current
    nativeLifecycleRef.current.active = true
    return () => {
      nativeLifecycleRef.current.active = false
      if (!installs.has(tabId) && !Array.from(pending.values()).includes(tabId)) return
      const script = buildCodevalanchePreviewInspectorHostMessageScript({
        [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true,
        type: "set_enabled",
        enabled: false,
        previewKey: null,
      })
      void evalScript(tabId, script).catch(() => undefined)
    }
  }, [nativeEvalScript, nativeTabId, overlayInstalls])

  // The numbers the page draws: one per chip still in the composer that was
  // picked on this page. Serialized so an unrelated re-render sends nothing.
  // Annotation wave 2: with nothing waiting in the composer, the numbers of the
  // last request stay on the page, amber while the agent works, green after.
  const waitingChips = chipSink?.chips ?? []
  const markersJson = JSON.stringify(buildCodevalanchePreviewAnnotationChipMarkers(
    waitingChips.length > 0 ? waitingChips : (chipSink?.sent ?? []),
    activePreviewKey,
  ))
  const buildSetPinsMessage = useCallback((): CodevalanchePreviewInspectorHostMessage => ({
    [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true,
    type: "set_pins",
    pins: JSON.parse(markersJson),
  }), [markersJson])

  useEffect(() => {
    sendHostMessage(buildSetPinsMessage())
  }, [buildSetPinsMessage, input.refreshKey, pageUrl, input.state.mode, sendHostMessage])

  // What the overlay should be told when a document announces itself: the
  // latest switch and markers, read at the moment the `ready` frame arrives.
  const latestHostStateRef = useRef({ enabled: overlayEnabled, previewKey: activePreviewKey, frameScale, cropsOnPick, buildSetPinsMessage })
  latestHostStateRef.current = { enabled: overlayEnabled, previewKey: activePreviewKey, frameScale, cropsOnPick, buildSetPinsMessage }

  // Crops the page is rendering for a pick, by request id (D11).
  const pendingCropRequestsRef = useRef(new Map<string, { crops: Map<string, string>; finish: () => void }>())
  useLayoutEffect(() => {
    const pending = pendingCropRequestsRef.current
    // An unmount answers every open request with what it has.
    return () => {
      for (const request of [...pending.values()]) request.finish()
    }
  }, [])

  useEffect(() => {
    input.dispatch({ type: "inspector/resetForSession" })
  }, [input.dispatch, pageUrl])

  useEffect(() => {
    if (!input.previewInspectorEnabled) {
      input.dispatch({ type: "inspector/reset" })
    }
  }, [input.dispatch, input.previewInspectorEnabled])

  /**
   * The crop of one picked element, rendered by the page now. Resolves to null
   * when the page cannot answer before the deadline.
   */
  const requestElementCrop = useCallback((target: { id: string; selector: string; route: string | null; pickId?: string }): Promise<string | null> => {
    const requestId = buildPreviewAnnotationId("annotation-crop")
    return new Promise((resolve) => {
      const crops = new Map<string, string>()
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        window.clearTimeout(deadline)
        pendingCropRequestsRef.current.delete(requestId)
        resolve(crops.get(target.id) ?? null)
      }
      const deadline = window.setTimeout(finish, PREVIEW_ANNOTATION_CROP_DEADLINE_MS)
      pendingCropRequestsRef.current.set(requestId, { crops, finish })
      const sent = sendHostMessage({
        [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true,
        type: "capture_pins",
        requestId,
        pins: [target],
      })
      if (!sent) finish()
    })
  }, [sendHostMessage])

  // A reload can keep the same URL. Scope the handshake and both image paths to one document.
  const cropSession = useMemo(() => ({}), [nativePageIdentity, activePreviewKey, overlayEnabled, browserSettings?.annotationScreenshots])
  const activeCropSession = useRef<object | null>(null)
  useLayoutEffect(() => {
    activeCropSession.current = cropSession
    return () => { activeCropSession.current = null }
  }, [cropSession])
  const quietWaitersRef = useRef(new Map<string, () => void>())

  const requestRealCrop = useCallback(async (
    evidence: CodevalanchePreviewInspectorElementEvidence,
    fallback: () => Promise<string | null>,
  ): Promise<string | null> => {
    const current = () => activeCropSession.current === cropSession
    if (!current()) return null
    // A second pick must not unhide the first one's overlay mid-capture.
    if (!nativeCapture || quietWaitersRef.current.size) return fallback()
    const requestId = buildPreviewAnnotationId("annotation-quiet")
    let deadline = 0
    let frame: string | null = null
    try {
      const quiet = new Promise<boolean>((resolve) => {
        quietWaitersRef.current.set(requestId, () => resolve(true))
        deadline = window.setTimeout(() => resolve(false), PREVIEW_ANNOTATION_QUIET_DEADLINE_MS)
      })
      const sent = sendHostMessage({ [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true, type: "set_quiet", quiet: true, requestId })
      if (sent && await quiet && current()) {
        window.clearTimeout(deadline)
        // The page restores its overlay after 1.5 s, including the quiet handshake.
        frame = await Promise.race([
          nativeCapture(),
          new Promise<null>((resolve) => { deadline = window.setTimeout(() => resolve(null), 1_000) }),
        ])
      }
    } catch {
      frame = null
    } finally {
      window.clearTimeout(deadline)
      quietWaitersRef.current.delete(requestId)
      if (current()) sendHostMessage({ [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true, type: "set_quiet", quiet: false })
    }
    if (!current()) return null
    const crop = frame ? await cropCodevalancheAnnotationRealPicture({ frame, rect: evidence.box ?? evidence.rect, viewport: evidence.viewport }).catch(() => null) : null
    return current() ? crop ?? fallback() : null
  }, [cropSession, nativeCapture, sendHostMessage])

  // Picks still waiting to hear where they were written (`element_source`), by pick id.
  const latePickSourcesRef = useRef(new Map<string, (sourceLocation: CodevalanchePreviewInspectorSourceLocation) => void>())

  useLayoutEffect(() => {
    const pending = latePickSourcesRef.current
    return () => pending.clear()
  }, [activePreviewKey, nativePageIdentity, input.refreshKey, input.annotationWorkspaceId])

  // The latest values a frame handler needs, read when the frame arrives.
  const recheck = input.nativeTransport?.recheckScope ? { scope: input.nativeTransport.recheckScope, epoch: input.refreshKey } : undefined
  const latestPickContextRef = useRef({
    recheck,
    mode: input.state.mode,
    activePreviewKey,
    chipSink,
    docked,
    nativeUrl,
    session: input.session,
    workspaceId: input.annotationWorkspaceId ?? null,
    screenshots: browserSettings?.annotationScreenshots ?? null,
    surfaceActive,
    notesAllowed,
    realCrop: nativeCapture ? requestRealCrop : null,
  })
  latestPickContextRef.current = {
    recheck,
    mode: input.state.mode,
    activePreviewKey,
    chipSink,
    docked,
    nativeUrl,
    session: input.session,
    workspaceId: input.annotationWorkspaceId ?? null,
    screenshots: browserSettings?.annotationScreenshots ?? null,
    surfaceActive,
    notesAllowed,
    realCrop: nativeCapture ? requestRealCrop : null,
  }

  const clearPageSelection = useCallback(() => {
    sendHostMessage({ [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true, type: "clear_selection" })
  }, [sendHostMessage])

  const { note, admits: admitsPick, open: openNote, settle: settleNote, point, ...noteActions } = useStudioAnnotationNote({
    chipSink,
    sendHostMessage,
    active: overlayEnabled && notesAllowed,
  })
  const previewIframeRef = input.previewIframeRef
  const readSurface = useCallback(() => nativeTabId
    ? document.querySelector(`[data-testid="codevalanche-browser-native-surface"][data-tab-id="${CSS.escape(nativeTabId)}"]`)
    : previewIframeRef.current, [nativeTabId, previewIframeRef])
  const readPageFrame = useCallback(() => previewIframeRef.current, [previewIframeRef])
  useStudioAnnotationPagePointer({ active: overlayEnabled && !docked, readPage: readPageFrame, point })

  /**
   * A click in annotate mode: the element becomes a chip in the composer at
   * once, and its picture and verified source file follow as they arrive.
   */
  const handleElementPicked = useCallback((evidence: CodevalanchePreviewInspectorElementEvidence, pressed: boolean) => {
    const context = latestPickContextRef.current
    if (context.mode !== "annotate" || !context.surfaceActive || !context.chipSink) return
    if (!admitsPick(pressed)) return
    clearPageSelection()
    if (!isPreviewEvidenceCurrent(evidence, context.activePreviewKey)) {
      context.chipSink.notify(context.docked
        ? studioT("studio.previewAnnotation.stalePage")
        : studioT("studio.previewAnnotation.staleLaunch"))
      return
    }
    const pageAddress = resolveCodevalanchePreviewAnnotationPageUrl(
      context.docked ? context.nativeUrl : context.session?.url,
      evidence.pageRoute,
    )
    // An outside site's errors and requests are its own business, and may hold
    // what the person typed there: only the project's own pages say them.
    const ownPage = context.notesAllowed && Boolean(pageAddress) && resolveCodevalancheAnnotationPageScope(pageAddress) === "workspace"
    const chip = buildCodevalanchePreviewAnnotationChip({
      id: buildPreviewAnnotationId("annotation"),
      evidence: ownPage ? evidence : { ...evidence, props: null, pageErrors: null, failedRequests: null },
      previewKey: context.activePreviewKey,
      pageUrl: pageAddress,
      createdAt: new Date().toISOString(),
    })
    // The note beside the element takes the keyboard: the composer keeps still.
    // A pick the arrows moved to the parent or child takes its chip's place.
    const opensNote = context.notesAllowed && Boolean(evidence.pickId)
    const quiet = { quiet: opensNote }
    const draft = { ...chip, image: null, recheck: ownPage ? context.recheck : undefined }
    const admission = evidence.replacesPickId
      ? context.chipSink.replaceByPick(evidence.replacesPickId, draft, quiet)
      : context.chipSink.add(draft, quiet)
    if (opensNote && context.activePreviewKey && (admission.added || admission.reason === "duplicate")) {
      // An element marked before opens with the note it has.
      const existing = admission.added ? null : context.chipSink.chips.find((waiting) => isSameCodevalanchePreviewAnnotationChipTarget(waiting, draft))
      openNote(evidence, context.activePreviewKey, existing ?? null)
    }
    if (!admission.added) {
      if (evidence.pickId) settleNote(evidence.pickId)
      if (admission.reason === "full") {
        context.chipSink.notify(studioT("studio.previewAnnotation.turn.limitReached", {
          limit: CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT,
        }))
      }
      return
    }
    const workspaceId = context.workspaceId
    // Only the project's own pages can have a source file, and only the
    // project's preview says which framework it runs.
    const resolveSource = (sourceLocation: CodevalanchePreviewInspectorSourceLocation | null | undefined) => ownPage && workspaceId
      ? resolveCodevalancheVerifiedPreviewSource({
        componentId: evidence.componentId,
        pageRoute: evidence.pageRoute,
        sourceBinding: evidence.sourceBinding,
        sourceLocation,
        component: evidence.component,
        preview: context.docked ? null : context.session,
        fileExists: (relativePath) => probeCodevalancheWorkspaceFile(workspaceId, relativePath),
      }).catch(() => null)
      : Promise.resolve(null)
    const sourcePromise = resolveSource(evidence.sourceLocation)
    // React 19 says where the element was written a moment after the pick
    // (`element_source`); that answer is the element's own place and beats a
    // guess from the route, whichever arrives first.
    const pick = { runtimeSource: false }
    if (evidence.pickId && ownPage) {
      const pickId = evidence.pickId
      latePickSourcesRef.current.set(pickId, (sourceLocation) => {
        latePickSourcesRef.current.delete(pickId)
        void resolveSource(sourceLocation).then((source) => {
          if (source?.confidence !== "runtime") return
          pick.runtimeSource = true
          admission.update({ source })
        })
      })
      if (latePickSourcesRef.current.size > 32) latePickSourcesRef.current.delete(latePickSourcesRef.current.keys().next().value!)
    }
    // The crop of THIS pick (owner, 14 Oct 2026): the page froze it when the
    // element was picked, so a page that changed since (a sheet it opened, a
    // render that moved the selector) does not change the picture.
    const askPage = () => requestElementCrop({
      id: chip.id,
      selector: evidence.selector,
      route: evidence.pageRoute || null,
      ...(evidence.pickId ? { pickId: evidence.pickId } : {}),
    })
    // The page's own pixels when the shell can picture the tab (annotation
    // wave 1); the page's drawing of itself otherwise, or when that fails.
    const cropPromise = context.screenshots === "never"
      ? Promise.resolve(null)
      : (context.realCrop ? context.realCrop(evidence, askPage) : askPage())
        .then((dataUrl) => dataUrl ? buildAnnotationFileFromDataUrl({ dataUrl, id: chip.id }) : null)
        .catch(() => null)
    void cropPromise.then(() => { if (evidence.pickId) settleNote(evidence.pickId) })
    void Promise.all([sourcePromise, cropPromise]).then(([source, file]) => {
      const patch: StudioAnnotationChipPatch = {}
      if (source && !pick.runtimeSource) patch.source = source
      if (file) patch.image = { file, previewUrl: URL.createObjectURL(file), askBeforeSending: context.screenshots === "ask" }
      if (patch.source || patch.image) admission.update(patch)
    })
  }, [admitsPick, clearPageSelection, openNote, requestElementCrop, settleNote])

  useEffect(() => {
    // The same frames whichever road they came by: the preview iframe's
    // `postMessage`, or the native tab's relay through the shell.
    // `pressed`: the shell saw a person press in the native tab just before it.
    const handleFrameMessage = (message: CodevalanchePreviewInspectorFrameMessage, pressed: boolean) => {
      if (message.type === "ready") {
        input.dispatch({ type: "inspector/setReady", ready: true })
        // A preview document that just loaded - Reload, a preview restart, a
        // full reload inside the app - starts with its overlay switched off,
        // and whatever was sent while it was loading was lost (D1). It says
        // `ready` once it can hear, and hears the current state now. A native
        // page is installed by the host itself, which sends the state with it.
        if (!docked) {
          const latest = latestHostStateRef.current
          sendHostMessage({
            [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true,
            type: "set_enabled",
            enabled: latest.enabled,
            previewKey: latest.previewKey,
            display: readHostDisplay(latest.frameScale),
            screenshots: latest.cropsOnPick,
          })
          sendHostMessage(latest.buildSetPinsMessage())
        }
        return
      }
      if (message.type === "pin_screenshot") {
        const request = pendingCropRequestsRef.current.get(message.requestId)
        if (request && message.dataUrl?.startsWith("data:image/")) request.crops.set(message.pinId, message.dataUrl)
        return
      }
      if (message.type === "quiet_ready") {
        quietWaitersRef.current.get(message.requestId)?.()
        return
      }
      if (message.type === "pin_screenshots_done") {
        pendingCropRequestsRef.current.get(message.requestId)?.finish()
        return
      }
      if (!surfaceActive) return
      if (message.type === "toggle_annotate") {
        // Any script of the page can post this: the person has to be using the page.
        // In a native tab the shell saw them press the chord.
        if (pressed || isPersonInFrame(input.previewIframeRef.current)) requestCodevalancheStudioBrowserAnnotate()
        return
      }
      if (message.type === "runtime_error") {
        if (docked && input.onPreviewDiagnostic && message.documentKey !== nativePageIdentity) return
        input.dispatch({ type: "inspector/setRuntimeError", error: message.message })
        if (docked) input.onPreviewDiagnostic?.(message)
        return
      }
      if (message.type === "preview_diagnostic") {
        if (docked && input.onPreviewDiagnostic && message.documentKey !== nativePageIdentity) return
        input.dispatch({ type: "inspector/setRuntimeError", error: message.diagnostic.message })
        if (docked) input.onPreviewDiagnostic?.(message)
        return
      }
      if (message.type === "selection_cleared") {
        input.dispatch({ type: "inspector/clearSelection" })
        return
      }
      if (message.type === "element_selected") {
        handleElementPicked(message.evidence, pressed)
        return
      }
      if (message.type === "element_source") {
        if (latestPickContextRef.current.notesAllowed) latePickSourcesRef.current.get(message.pickId)?.(message.sourceLocation)
        return
      }
    }

    if (nativeSubscribe && nativeTabId) {
      // Only this tab's frames, and only frames the protocol recognizes: the
      // relay is reachable by any script on the page, so a frame is data.
      return nativeSubscribe((event) => {
        if (event.type !== "inspector" || event.tabId !== nativeTabId) return
        if (!isCodevalanchePreviewInspectorFrameMessage(event.payload)) return
        handleFrameMessage(event.payload, event.pressed === true)
      })
    }

    const handleMessage = (event: MessageEvent) => {
      // CV-026: this frame (source) at its sandboxed origin, nothing else.
      if (!isCodevalancheOwnFrameMessageEvent(event, input.previewIframeRef.current?.contentWindow)) {
        return
      }
      if (!isCodevalanchePreviewInspectorFrameMessage(event.data)) {
        return
      }
      handleFrameMessage(event.data, false)
    }

    window.addEventListener("message", handleMessage)
    return () => window.removeEventListener("message", handleMessage)
  }, [docked, handleElementPicked, input.dispatch, input.onPreviewDiagnostic, input.previewIframeRef, nativePageIdentity, nativeSubscribe, nativeTabId, sendHostMessage, surfaceActive])

  useEffect(() => {
    sendHostMessage({
      [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true,
      type: "set_enabled",
      enabled: overlayEnabled,
      previewKey: activePreviewKey,
      documentKey: docked ? nativePageIdentity : null,
      display: readHostDisplay(frameScale),
      screenshots: cropsOnPick,
    })
    // Switching a native page on installs the overlay just now, so the
    // markers it should be drawing follow in the same breath.
    if (docked && overlayEnabled) sendHostMessage(buildSetPinsMessage())
  }, [
    activePreviewKey,
    buildSetPinsMessage,
    cropsOnPick,
    docked,
    frameScale,
    nativePageIdentity,
    overlayEnabled,
    input.refreshKey,
    pageUrl,
    sendHostMessage,
  ])

  // The chips live in the chat composer; only the note is drawn here.
  if (!note) return null
  return (
    <CodevalancheStudioAnnotationNoteCard
      note={note}
      numbers={note.picks.flatMap((pick) => {
        const index = waitingChips.findIndex((chip) => chip.previewKey === note.previewKey && chip.evidence.pickId === pick.pickId)
        return index < 0 ? [] : [index + 1]
      })}
      readSurface={readSurface}
      frozenPage={docked}
      actions={noteActions}
    />
  )
}

/** The keyboard is in the frame, and a real key or press just reached this window or a frame in it. */
function isPersonInFrame(frame: HTMLIFrameElement | null) {
  return frame !== null && document.activeElement === frame && navigator.userActivation?.isActive === true
}

function readHostDisplay(frameScale: number) {
  const devicePixelRatio = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  return { devicePixelRatio, frameScale }
}

function postPreviewInspectorHostMessage(
  iframe: HTMLIFrameElement | null,
  message: CodevalanchePreviewInspectorHostMessage,
) {
  try {
    const target = iframe?.contentWindow
    if (!target) return false
    target.postMessage(message, "*")
    return true
  } catch {
    // Inspector control is best-effort; preview execution must continue.
    return false
  }
}

function isPreviewEvidenceCurrent(
  evidence: CodevalanchePreviewInspectorElementEvidence,
  activePreviewKey: string | null,
) {
  return Boolean(activePreviewKey) && evidence.previewKey === activePreviewKey
}

/**
 * Whether a file exists in the workspace, asked of the bounded read-only probe
 * the editor's file watcher uses (never a file body). Anything but a clear
 * "present" is "not known to exist".
 */
async function probeCodevalancheWorkspaceFile(workspaceId: string, relativePath: string) {
  const response = await requestCodevalancheWorkspace(workspaceId, `/files/status?path=${encodeURIComponent(relativePath)}`,
    { cache: "no-store" },
  )
  if (!response.ok) return false
  const payload = await response.json().catch(() => null) as { ok?: unknown; probe?: { state?: unknown } } | null
  return payload?.ok === true && payload.probe?.state === "present"
}

function buildAnnotationFileFromDataUrl(input: {
  dataUrl: string
  id: string
}) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(input.dataUrl)
  if (!match) {
    return null
  }
  try {
    // The Studio document can display data URLs, but connect-src forbids fetching them.
    const binary = atob(decodeURIComponent(input.dataUrl.slice(match[0].length)))
    if (binary.length === 0) {
      return null
    }
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    const extension = match[1]?.toLowerCase() === "image/jpeg"
      ? "jpg"
      : match[1]?.toLowerCase() === "image/webp"
        ? "webp"
        : "png"
    return new File([bytes], `${input.id.replace(/[^A-Za-z0-9_-]+/g, "-")}.${extension}`, {
      type: match[1],
      lastModified: Date.now(),
    })
  } catch {
    return null
  }
}

function buildPreviewAnnotationId(prefix: string) {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
