"use client"

/**
 * Codevalanche Studio - interactive terminal session controller.
 *
 * Owns bridge calls and tab state. Deliberately holds no xterm reference and
 * no DOM: the surface component renders, this decides. Routing rules all come
 * from the pure tabs model so the same behaviour is under test without a
 * browser.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import {
  applyCodevalancheDesktopPtyLiveFrame,
  applyCodevalancheDesktopPtyReplay,
  resolveCodevalancheDesktopPtyBridge,
  resolveCodevalancheDesktopPtyDirectory,
  type CodevalancheDesktopPtyBridge,
  type CodevalancheDesktopPtyEvent,
} from "@/lib/desktop/codevalancheDesktopPtyClient"
import {
  adoptCodevalancheDesktopPtySession,
  createCodevalancheDesktopPtySession,
  isCodevalancheDesktopPtyOwner,
  markCodevalancheDesktopPtySessionStarting,
} from "@/lib/desktop/codevalancheDesktopPtySessionModel"
import {
  CODEVALANCHE_STUDIO_PTY_OUTPUT_PAUSED_NOTICE,
  CODEVALANCHE_STUDIO_PTY_UNAVAILABLE_NOTICE,
  classifyCodevalancheStudioPtyReplayNotice,
  createCodevalancheStudioPtyGapNotice,
  createCodevalancheStudioPtyNotice,
  describeCodevalancheStudioPtyBlockedPlan,
  describeCodevalancheStudioPtyStartFailure,
  isSameCodevalancheStudioPtyOutputNotice,
  type CodevalancheStudioPtyOutputNotice,
} from "./codevalancheStudioPtyNotices"
import { useCodevalancheStudioPtyFailure } from "./useCodevalancheStudioPtyFailure"
import { createCodevalancheStudioPtyMissingOutput } from "./codevalancheStudioPtyMissingOutput"
import {
  reportCodevalancheStudioCliSignInTerminalFailure,
  subscribeCodevalancheStudioCliSignInTerminalRequests,
  takeCodevalancheStudioCliSignInTerminalRequest,
  watchCodevalancheStudioCliSignIn,
} from "./codevalancheStudioCliSignInTerminal"
import {
  buildCodevalancheStudioTerminalConversationKey,
  codevalancheStudioTerminalShellOwners,
  isCodevalancheStudioTerminalDraftHandoff,
  restrictCodevalancheStudioTerminalTabs,
  type CodevalancheStudioTerminalConversation,
} from "./codevalancheStudioTerminalShellOwners"
import {
  addCodevalancheDesktopPtyTab,
  applyCodevalancheDesktopPtyExit,
  applyCodevalancheDesktopPtyResize,
  applyCodevalancheDesktopPtyStarted,
  closeCodevalancheDesktopPtyTab,
  closeCodevalancheDesktopPtyTabLiveFirst,
  createCodevalancheDesktopPtyTabs,
  getCodevalancheDesktopPtySession,
  listCodevalancheDesktopPtyTabs,
  resolveCodevalancheDesktopPtyInputTarget,
  routeCodevalancheDesktopPtyFrame,
  setActiveCodevalancheDesktopPtyTab,
} from "@/lib/desktop/codevalancheDesktopPtyTabsModel"
import type {
  CodevalancheDesktopPtyOwner,
  CodevalancheDesktopPtySession,
  CodevalancheDesktopShellKind,
} from "@/lib/desktop/codevalancheDesktopPtyTypes"

import { writeCodevalancheDesktopPtyInput } from "../../../lib/desktop/codevalancheDesktopPtyInput.ts"
import { createCodevalancheDesktopPtyDelivery, type CodevalanchePtyWriter } from "../../../lib/desktop/codevalancheDesktopPtyDelivery.ts"
import { applyCodevalancheDesktopPtyReplayCursor } from "../../../lib/desktop/codevalancheDesktopPtyReplayCursor.cjs"
import { measureCodevalancheDesktopPtyChunk } from "../../../lib/desktop/codevalancheDesktopPtyOutputBuffer.ts"
import { useCodevalancheStudioLaunchServerTabs } from "./useCodevalancheStudioLaunchServerTabs.ts"
import { closedCodevalancheStudioPtySessionIds, restoreCodevalancheStudioEndedPtySession, selectCodevalancheStudioRestorablePtySessions } from "./codevalancheStudioPtyRestart.ts"

/** The window's one record of whose shells are whose; it outlives every Terminal pane. */
const owners = codevalancheStudioTerminalShellOwners

/** A conversation as the Terminal showed it. */
type CodevalancheStudioTerminalShownConversation = {
  readonly key: string | null
  readonly workspaceId: string | null
  readonly conversationId: string | null
  /** The project's conversations when it was shown: one created from a New task is not among them. */
  readonly listedConversationIds: ReadonlySet<string>
  /** The New task whose shells this conversation is taking over, if it was created from one. */
  readonly handoffFrom: string | null
}

function describeShownConversation(
  key: string | null,
  conversation: CodevalancheStudioTerminalConversation | null,
): CodevalancheStudioTerminalShownConversation {
  return {
    key,
    workspaceId: conversation?.workspaceId ?? null,
    conversationId: conversation?.conversationId ?? null,
    listedConversationIds: new Set((conversation?.conversations ?? []).map((row) => row.id)),
    handoffFrom: null,
  }
}

/**
 * The conversation a Terminal showed last in this window, kept while no
 * Terminal is open: a New task whose Terminal was closed before it became a
 * conversation still hands its shells over when that conversation opens its
 * Terminal.
 */
let lastShownTerminalConversation: CodevalancheStudioTerminalShownConversation | null = null

/**
 * A plan the HOST built and kept, on its way to being started.
 *
 * There used to be a pending-approval record here. The host raised a native
 * "Start a terminal?" modal for every interactive shell, and the Studio showed
 * a passive notice pointing at it ("Codevalanche is asking you to approve this
 * in its own window") with a Cancel that sent `approved: false`. The owner
 * removed that prompt on 7 Oct 2026: a terminal the person opens starts at
 * once, with no approval step (`desktop/src-tauri/src/commands/authorities/pty_plan.rs`
 * records the decision and its trade-off). Nothing waits for an answer now, so
 * there is no approval step here to show or to withdraw.
 *
 * Every field is read off the host's plan, never defaulted here.
 */
type CodevalancheStudioPtyPlannedSession = {
  sessionId: string
  workspaceRoot: string
  shell: CodevalancheDesktopShellKind
  cwd: string
  /** Who this session will belong to, as the host stamped it. */
  owner: CodevalancheDesktopPtyOwner
}

/**
 * How an `openSession` call ended. `error` is the host's code when it gave one,
 * or a fixed local code; the person-facing sentence is still the hook's `error`
 * state.
 */
export type CodevalancheStudioPtyOpenOutcome = {
  readonly ok: boolean
  readonly sessionId: string | null
  readonly error: string | null
}

/**
 * Text typed into a new session once it is running (lot C, C3: a CLI sign-in
 * command). It is written when the shell first prints (its prompt), or after
 * this long at the latest, so it lands at the prompt rather than during start.
 */
const CODEVALANCHE_STUDIO_PTY_INITIAL_INPUT_FALLBACK_MS = 1_500

export function areCodevalancheStudioPtyWorkspaceRootsEqual(left: string | null | undefined, right: string | null | undefined): boolean {
  const normalize = (root: string | null | undefined) => root?.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() || null
  const normalizedLeft = normalize(left)
  return normalizedLeft !== null && normalizedLeft === normalize(right)
}

/**
 * Whether a shell the host lists is this project's (ui-1141). Several projects
 * may share one folder, so a shell that names its project is that project's
 * alone; one that names none (opened before shells carried it) goes by folder.
 */
function isCodevalancheStudioPtyShellOfProject(
  record: { readonly workspaceRoot?: string; readonly workspaceId?: string | null },
  workspaceRoot: string | null,
  workspaceId: string | null,
): boolean {
  if (record.workspaceId && workspaceId) return record.workspaceId === workspaceId
  return !record.workspaceRoot || areCodevalancheStudioPtyWorkspaceRootsEqual(record.workspaceRoot, workspaceRoot)
}

export function useCodevalancheStudioPtySessions(input: {
  workspaceRoot: string | null
  /**
   * The shell a session opened with no explicit argument should use — the
   * "Integrated terminal shell" preference, already reconciled against what
   * this machine actually has (`useCodevalancheDesktopTerminalPreferences`).
   *
   * Only NEW sessions read it. Nothing in this hook re-launches, re-plans or
   * relabels a session that already exists, so changing the preference while a
   * shell is open leaves that shell exactly as it is.
   *
   * `null` (or omitted) lets the native PTY authority choose its platform's
   * default, including PowerShell on Windows and zsh on macOS.
   */
  preferredShell?: CodevalancheDesktopShellKind | null
  /**
   * Set only on the side panel's terminal: this instance takes Settings'
   * CLI sign-in requests (`codevalancheStudioCliSignInTerminal.ts`). One
   * instance takes them, so a request cannot start two sessions.
   */
  acceptsCliSignIn?: boolean
  /**
   * The conversation on screen (owner, 14 Oct 2026, afternoon): the terminal
   * shows its shells and no other's, and a shell opened here is its own
   * (`codevalancheStudioTerminalShellOwners.ts`). Omitted: every shell, as
   * before shells had a conversation.
   */
  conversation?: CodevalancheStudioTerminalConversation | null
}) {
  /** Every shell this window knows, whichever conversation it belongs to. */
  const [tabs, setTabs] = useState(createCodevalancheDesktopPtyTabs)
  /**
   * The conversation that took a CLI sign-in request (null: none; "" without
   * conversations). The surface reads it to skip its own automatic session:
   * the sign-in session IS the terminal the panel was opened for, and a
   * second shell beside it would be noise. Another conversation's Terminal
   * still opens its own.
   */
  const [cliSignInHandledFor, setCliSignInHandledFor] = useState<string | null>(null)

  // --- whose shells are on screen --------------------------------------------
  const ownersVersion = useSyncExternalStore(owners.subscribe, owners.version, owners.version)
  const conversation = input.conversation ?? null
  /** The project on screen: its shells are its own on a folder others share (ui-1141). */
  const projectId = conversation?.workspaceId ?? null
  const conversationKey = conversation
    ? buildCodevalancheStudioTerminalConversationKey(conversation.workspaceId, conversation.conversationId)
    : null
  const conversationKeyRef = useRef(conversationKey)
  conversationKeyRef.current = conversationKey
  // A Terminal opening again starts from the conversation the last one showed,
  // so a New task that became this conversation meanwhile is still seen.
  const [shown, setShown] = useState(() => lastShownTerminalConversation?.key != null
    ? { ...lastShownTerminalConversation, handoffFrom: null }
    : describeShownConversation(conversationKey, conversation))
  let shownNow = shown
  if (shown.key !== conversationKey) {
    // Adjusted during render, so the first frame of a conversation already
    // shows its own shells. A New task that just became this conversation
    // hands its shells over (moved in the layout effect below) and they stay
    // on screen, running, with nothing replayed.
    const handoff = conversation !== null && conversationKey !== null && shown.key !== null
      && isCodevalancheStudioTerminalDraftHandoff({
        from: shown,
        to: conversation,
        toHasOwn: owners.has(conversationKey),
      })
      // A shell still being asked for in the New task goes with it too (E-02).
      && (owners.has(shown.key) || owners.hasPending(shown.key))
    shownNow = { ...describeShownConversation(conversationKey, conversation), handoffFrom: handoff ? shown.key : null }
    setShown(shownNow)
  }
  const handoffFrom = shownNow.handoffFrom
  useLayoutEffect(() => {
    if (handoffFrom && conversationKey) owners.handOff(handoffFrom, conversationKey)
  }, [handoffFrom, conversationKey])
  useEffect(() => {
    if (shown.key !== null) lastShownTerminalConversation = shown
  }, [shown])
  const visibleSessionIds = useMemo(() => conversationKey === null ? null : new Set([
    ...owners.shellsOf(conversationKey),
    ...(handoffFrom ? owners.shellsOf(handoffFrom) : []),
  ]), [conversationKey, handoffFrom, ownersVersion])
  /** The tabs of the conversation on screen: what the terminal shows, types into and resizes. */
  const visibleTabs = useMemo(() => visibleSessionIds === null || conversationKey === null
    ? tabs
    : restrictCodevalancheStudioTerminalTabs(tabs, visibleSessionIds, owners.activeOf(conversationKey)),
  [tabs, visibleSessionIds, conversationKey])
  const { error, setError } = useCodevalancheStudioPtyFailure(conversationKey, handoffFrom)
  const [initialAdoption, setInitialAdoption] = useState<{
    workspaceRoot: string | null
    status: "pending" | "available" | "unavailable" | "failed"
    liveWorkspaceSession: boolean
  }>({ workspaceRoot: null, status: "pending", liveWorkspaceSession: false })

  const bridgeRef = useRef<CodevalancheDesktopPtyBridge | null>(null)
  const deliveriesRef = useRef(new Map<string, ReturnType<typeof createCodevalancheDesktopPtyDelivery<CodevalancheStudioPtyOutputNotice>>>())
  const replayRequestsRef = useRef(new Map<string, Promise<void>>())
  const replayAgainRef = useRef(new Set<string>())
  const replayResyncTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  // Facts, not sentences: the surface words them in the reader's language (E-10).
  const [outputNotices, setOutputNotices] = useState<ReadonlyMap<string, CodevalancheStudioPtyOutputNotice>>(new Map())
  const lastOutputNoticesRef = useRef(new Map<string, CodevalancheStudioPtyOutputNotice>())
  const [missingOutput] = useState(createCodevalancheStudioPtyMissingOutput)
  const pausedOutputsRef = useRef(new Set<string>())
  /** Latest tabs, so the event subscription never routes on a stale closure. */
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  /**
   * The conversation on screen's tabs. Output, keystrokes, resizes and Ctrl+C
   * are routed through these only: a hidden conversation's shell keeps
   * running untouched, and its output comes back from the host's replay when
   * its conversation is on screen again.
   */
  const visibleTabsRef = useRef(visibleTabs)
  visibleTabsRef.current = visibleTabs
  const writersRef = useRef(new Map<string, CodevalanchePtyWriter>())
  // Input is ordered per shell: a write the host has not answered (a full
  // ConPTY pipe, a child that stopped reading) holds back only its own
  // shell's later keystrokes, never another shell's.
  const inputWritesRef = useRef(new Map<string, Promise<void>>())
  const inputEpochRef = useRef(0)
  const attachmentEpochsRef = useRef(new Map<string, number>())
  // A directory entry can restore the exit without the live stream's drop counters.
  type ObservedExit = Pick<Extract<CodevalancheDesktopPtyEvent, { type: "exit" }>,
    "type" | "sessionId" | "exitCode" | "signal" | "endedAt" | "closedByUser">
  const observedExitsRef = useRef(new Map<string, ObservedExit>())
  /**
   * Per-session admitted offset, including bounded pending writes. The delivery's
   * safeCursor advances only after sink consumption; replayCursor keeps a host-issued checkpoint.
   */
  const cursorsRef = useRef(new Map<string, number>())
  /** Lets the frame subscription request a resync without re-subscribing. */
  const reattachSessionRef = useRef<(sessionId: string) => Promise<void>>(async () => {})
  /** Sessions that can no longer emit: a CLI sign-in watch ends at once for one. */
  const retiredSessionIdsRef = useRef(new Set<string>())
  /** Initial input waiting for a new session's first output (see below). */
  const pendingInitialInputRef = useRef(new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>())
  /** Sessions running a CLI sign-in, and the re-check watch each one holds. */
  const cliSignInSessionsRef = useRef(new Map<string, { end(): void }>())
  /** Writes a session's waiting initial input, once. */
  const writeInitialInputRef = useRef((sessionId: string) => {
    const pendingInput = pendingInitialInputRef.current.get(sessionId)
    if (!pendingInput) return
    clearTimeout(pendingInput.timer)
    pendingInitialInputRef.current.delete(sessionId)
    const bridge = bridgeRef.current
    if (bridge) void bridge.write(sessionId, pendingInput.text)
  })

  const cancelSessionResync = useCallback((sessionId: string) => {
    const timer = replayResyncTimersRef.current.get(sessionId)
    if (timer !== undefined) clearTimeout(timer)
    replayResyncTimersRef.current.delete(sessionId)
  }, [])
  const scheduleSessionResync = useCallback((sessionId: string) => {
    const timers = replayResyncTimersRef.current
    if (!writersRef.current.has(sessionId) || retiredSessionIdsRef.current.has(sessionId) || timers.has(sessionId)) return
    // A persistently stale replay must not become an immediate I/O loop.
    // Initial attachment and explicit user requests still resume at once.
    const timer = setTimeout(() => {
      if (timers.get(sessionId) !== timer) return
      timers.delete(sessionId)
      if (writersRef.current.has(sessionId) && !retiredSessionIdsRef.current.has(sessionId)) void reattachSessionRef.current(sessionId)
    }, 5_000)
    timers.set(sessionId, timer)
  }, [])

  useEffect(() => {
    bridgeRef.current = resolveCodevalancheDesktopPtyBridge()
    if (!bridgeRef.current) setError(CODEVALANCHE_STUDIO_PTY_UNAVAILABLE_NOTICE)
  }, [setError])

  const getDelivery = useCallback((sessionId: string) => {
    let delivery = deliveriesRef.current.get(sessionId)
    if (!delivery) {
      delivery = createCodevalancheDesktopPtyDelivery<CodevalancheStudioPtyOutputNotice>({
        onNotice: (reported, droppedBytes, kind) => {
          let notice = reported
          if (droppedBytes > 0) {
            notice = createCodevalancheStudioPtyGapNotice(missingOutput.add(sessionId, droppedBytes, kind))
          }
          pausedOutputsRef.current.delete(sessionId)
          const kept = lastOutputNoticesRef.current; kept.delete(sessionId); kept.set(sessionId, notice)
          while (kept.size > 128) kept.delete(kept.keys().next().value!)
          setOutputNotices((current) => {
          if (isSameCodevalancheStudioPtyOutputNotice(current.get(sessionId), notice)) return current
          const next = new Map(current); next.delete(sessionId); next.set(sessionId, notice)
          while (next.size > 128) next.delete(next.keys().next().value!)
          return next
          })
        },
        onFailure: (safeCursor) => {
          cursorsRef.current.set(sessionId, safeCursor)
          pausedOutputsRef.current.add(sessionId)
          setOutputNotices((current) => new Map(current).set(sessionId, CODEVALANCHE_STUDIO_PTY_OUTPUT_PAUSED_NOTICE))
        },
        onProgress: () => {
          if (!pausedOutputsRef.current.delete(sessionId)) return
          setOutputNotices((current) => {
            const next = new Map(current), previous = lastOutputNoticesRef.current.get(sessionId)
            if (previous) next.set(sessionId, previous); else next.delete(sessionId)
            return next
          })
        },
        onResync: () => {
          if (replayRequestsRef.current.has(sessionId)) replayAgainRef.current.add(sessionId)
          else void reattachSessionRef.current(sessionId)
        },
      })
      const writer = writersRef.current.get(sessionId)
      if (writer) delivery.setWriter(writer)
      deliveriesRef.current.set(sessionId, delivery)
    }
    return delivery
  }, [])
  /** Registers the sink that writes a session's bytes into its terminal. */
  const registerWriter = useCallback((sessionId: string, writer: CodevalanchePtyWriter | null) => {
    if (writer) {
      writersRef.current.set(sessionId, writer)
      const delivery = getDelivery(sessionId)
      delivery.setWriter(writer)
      void delivery.flush()
    }
    else {
      cancelSessionResync(sessionId)
      missingOutput.screenLeft(sessionId)
      writersRef.current.delete(sessionId)
      cursorsRef.current.delete(sessionId)
      deliveriesRef.current.get(sessionId)?.dispose()
      deliveriesRef.current.delete(sessionId)
      replayRequestsRef.current.delete(sessionId)
      replayAgainRef.current.delete(sessionId)
      attachmentEpochsRef.current.set(sessionId, (attachmentEpochsRef.current.get(sessionId) ?? 0) + 1)
    }
  }, [getDelivery, cancelSessionResync])

  useEffect(() => () => {
    inputEpochRef.current += 1
    const screens = new Set([...writersRef.current.keys(), ...cursorsRef.current.keys(), ...deliveriesRef.current.keys()])
    for (const sessionId of screens) registerWriter(sessionId, null)
    for (const pending of pendingInitialInputRef.current.values()) clearTimeout(pending.timer)
    pendingInitialInputRef.current.clear()
    inputWritesRef.current.clear()
    for (const watch of cliSignInSessionsRef.current.values()) watch.end()
    cliSignInSessionsRef.current.clear()
  }, [registerWriter])
  const flushSession = useCallback((sessionId: string) => getDelivery(sessionId).flush(), [getDelivery])

  /** Releases every renderer-owned resource for a session that can no longer emit. */
  const releaseSessionResources = useCallback((sessionId: string, detachScreen = true) => {
    retiredSessionIdsRef.current.add(sessionId)
    cancelSessionResync(sessionId)
    if (detachScreen) {
      deliveriesRef.current.get(sessionId)?.dispose()
      deliveriesRef.current.delete(sessionId)
      replayRequestsRef.current.delete(sessionId)
      replayAgainRef.current.delete(sessionId)
      cursorsRef.current.delete(sessionId)
      writersRef.current.delete(sessionId)
      attachmentEpochsRef.current.set(sessionId, (attachmentEpochsRef.current.get(sessionId) ?? 0) + 1)
    }
    const pendingInput = pendingInitialInputRef.current.get(sessionId)
    if (pendingInput) clearTimeout(pendingInput.timer)
    pendingInitialInputRef.current.delete(sessionId)
    inputWritesRef.current.delete(sessionId)
    // A CLI sign-in session that ended (or whose tab was closed) is the
    // signal to check the sign-in again.
    cliSignInSessionsRef.current.get(sessionId)?.end()
    cliSignInSessionsRef.current.delete(sessionId)
  }, [cancelSessionResync])

  useEffect(() => {
    const bridge = bridgeRef.current
    if (!bridge) return undefined
    return bridge.subscribe((event: CodevalancheDesktopPtyEvent) => {
      if (event.type === "data") {
        const routed = routeCodevalancheDesktopPtyFrame(visibleTabsRef.current, event)
        // Frames for unknown, exited or closed sessions are discarded here,
        // and so are a hidden conversation's: no screen shows them, and the
        // replay repaints them in full when one does.
        if (!routed.accepted) return
        const cursor = cursorsRef.current.get(routed.sessionId) ?? 0
        const applied = applyCodevalancheDesktopPtyLiveFrame(cursor, {
          data: routed.data,
          fromOffset: event.fromOffset,
          toOffset: event.toOffset,
        })
        // A frame already covered by a replay is dropped whole, drops included:
        // its accounting was reported the first time those bytes arrived.
        if (applied.status === "duplicate") return
        const delivery = getDelivery(routed.sessionId)
        if (applied.resyncRequired) delivery.requestResync()
        else {
          const accepted = delivery.enqueue({
            kind: "live", data: applied.write,
            fromOffset: applied.nextCursor - measureCodevalancheDesktopPtyChunk(applied.write), toOffset: applied.nextCursor,
            notice: routed.drops && routed.drops.droppedBytes > 0 ? createCodevalancheStudioPtyGapNotice(routed.drops.droppedBytes) : undefined,
            droppedBytes: routed.drops?.droppedBytes,
          })
          if (accepted) cursorsRef.current.set(routed.sessionId, applied.nextCursor)
        }
        void delivery.flush()
        // The shell has printed (its prompt): type the waiting initial input.
        writeInitialInputRef.current(routed.sessionId)
        return
      }
      if (event.type === "exit") {
        observedExitsRef.current.set(event.sessionId, event)
        releaseSessionResources(event.sessionId, event.closedByUser)
        // A shell that ended on its own keeps its tab (and its conversation)
        // until it is closed; one closed by the person has no tab left.
        if (event.closedByUser) owners.release([event.sessionId])
        setTabs((current) => event.closedByUser
          ? closeCodevalancheDesktopPtyTab(current, event.sessionId).tabs
          : applyCodevalancheDesktopPtyExit(current, {
            sessionId: event.sessionId,
            exitCode: event.exitCode,
            signal: event.signal,
            endedAt: event.endedAt,
          }))
      }
    })
  }, [getDelivery, releaseSessionResources])

  const preferredShell = input.preferredShell ?? null
  const reportOpenError = useCallback((failedIn?: string | null) => {
    setError(describeCodevalancheStudioPtyStartFailure("pty_open_failed"), failedIn)
  }, [setError])
  /**
   * A session that never started has no tab (Q82). The tab strip lists shells
   * that exist or existed; an "Ended" tab for a start the host refused, or the
   * person declined, was a dead tab with nothing behind it.
   */
  const dropUnstartedSession = useCallback((sessionId: string) => {
    setTabs((current) => closeCodevalancheDesktopPtyTab(current, sessionId).tabs)
    releaseSessionResources(sessionId)
    owners.release([sessionId])
  }, [releaseSessionResources])
  const openSession = useCallback(async (
    requestedShell?: CodevalancheDesktopShellKind,
    viewport?: { cols: number; rows: number },
    options?: {
      /**
       * Typed into the session once it is running. Only the CLI sign-in path
       * passes it, with the line the sign-in route built from its fixed plan.
       */
      readonly initialInput?: string
    },
  ): Promise<CodevalancheStudioPtyOpenOutcome> => {
    const refused = (error: string, sessionId: string | null = null): CodevalancheStudioPtyOpenOutcome =>
      ({ ok: false, sessionId, error })
    const bridge = bridgeRef.current
    if (!bridge) { setError(CODEVALANCHE_STUDIO_PTY_UNAVAILABLE_NOTICE); return refused("pty_bridge_unavailable") }
    if (!input.workspaceRoot) {
      setError(createCodevalancheStudioPtyNotice("studio.terminal.error.noProject"))
      return refused("pty_workspace_missing")
    }

    // An explicit argument (a "new PowerShell terminal" menu entry, say) always
    // wins over the preference: the user named a shell for this session.
    const shell = requestedShell ?? preferredShell ?? undefined
    // The shell is the conversation's where it was asked for, even if another
    // one is on screen by the time the host answers.
    // Read once the answer is in: a New task that became a conversation
    // meanwhile takes the shell with it, the next New task does not (E-02).
    const askedIn = conversationKeyRef.current
    const ticket = askedIn !== null ? owners.beginClaim(askedIn) : null
    setError(null)
    let planned: Awaited<ReturnType<CodevalancheDesktopPtyBridge["plan"]>>
    try {
      planned = await bridge.plan({ workspaceRoot: input.workspaceRoot, ...(projectId ? { workspaceId: projectId } : {}), shell })
    } catch {
      reportOpenError(ticket ? owners.resolveClaim(ticket) : null)
      return refused("pty_plan_failed")
    } finally {
      if (ticket) owners.settleClaim(ticket)
    }
    const ownerKey = ticket ? owners.resolveClaim(ticket) : null
    const plannedSessionId = planned.sessionId
    if (!planned.ok || !planned.plan || !plannedSessionId) {
      setError(describeCodevalancheStudioPtyStartFailure(planned.error ?? "pty_plan_failed"), ownerKey)
      return refused("pty_plan_failed")
    }
    if (planned.plan.risk === "blocked") {
      setError(describeCodevalancheStudioPtyBlockedPlan(planned.plan.reason), ownerKey)
      return refused("pty_plan_blocked", plannedSessionId)
    }
    // The owner is read off the host's answer, never defaulted here. A plan the
    // main process could not attribute is refused rather than shown as "You":
    // inventing an owner in the renderer is exactly the self-attestation this
    // whole seam exists to remove.
    if (!isCodevalancheDesktopPtyOwner(planned.plan.owner)) {
      setError(describeCodevalancheStudioPtyStartFailure("codevalanche_pty_owner_invalid"), ownerKey)
      await bridge.close(plannedSessionId).catch(() => {})
      return refused("pty_owner_unconfirmed", plannedSessionId)
    }
    // Started at once: no approval step to show and nothing to wait for (owner
    // decision, 7 Oct 2026 — see `CodevalancheStudioPtyPlannedSession`).
    try {
      return await startPlannedSessionRef.current(
        {
          sessionId: plannedSessionId,
          workspaceRoot: planned.plan.workspaceRoot,
          shell: planned.plan.shell,
          cwd: planned.plan.cwd,
          owner: planned.plan.owner,
        },
        viewport ?? { cols: 80, rows: 24 },
        options?.initialInput,
        ownerKey,
      )
    } catch {
      reportOpenError(ownerKey)
      dropUnstartedSession(plannedSessionId)
      await bridge.close(plannedSessionId).catch(() => {})
      return refused("pty_start_failed", plannedSessionId)
    }
  }, [input.workspaceRoot, projectId, preferredShell, reportOpenError, setError, dropUnstartedSession])

  /**
   * The spawn of a plan the host built.
   *
   * NOTE WHAT IS NOT SENT: `approved: true`. It used to be here and it used
   * to be the entire authorization — the one thing between a compromised
   * webview and an interactive shell it could then drive through
   * `pty.write`. The host-built plan (admitted workspace, contained cwd,
   * governed shell) is the authorization now, so a renderer-asserted `true`
   * grants nothing and sending it would only be a claim this side has no
   * standing to make.
   */
  const startPlannedSession = useCallback(async (
    planned: CodevalancheStudioPtyPlannedSession,
    viewport: { cols: number; rows: number },
    initialInput?: string,
    /** The conversation the shell belongs to; null where shells have none. */
    ownerKey: string | null = null,
  ): Promise<CodevalancheStudioPtyOpenOutcome> => {
    const bridge = bridgeRef.current
    if (!bridge || !planned) return { ok: false, sessionId: planned?.sessionId ?? null, error: "pty_bridge_unavailable" }
    // Claimed before its tab exists, so the tab is never shown to another
    // conversation, not even for one frame.
    if (ownerKey !== null) owners.claim(ownerKey, planned.sessionId)

    const session = markCodevalancheDesktopPtySessionStarting(createCodevalancheDesktopPtySession({
      sessionId: planned.sessionId,
      workspaceRoot: planned.workspaceRoot,
      cwd: planned.cwd,
      shell: planned.shell,
      // The stamp the host put on the plan, carried through unchanged.
      owner: planned.owner,
      cols: viewport.cols,
      rows: viewport.rows,
      createdAt: new Date().toISOString(),
    }))
    retiredSessionIdsRef.current.delete(planned.sessionId)
    // The tab appears in `starting` immediately, and refuses input until the
    // PTY actually exists.
    setTabs((current) => addCodevalancheDesktopPtyTab(current, session))

    const started = await bridge.start({
      sessionId: planned.sessionId,
      cols: viewport.cols,
      rows: viewport.rows,
    })
    if (!started.ok || typeof started.pid !== "number" || started.pid <= 0) {
      // A plain sentence, the code under Details, and no dead tab (Q82).
      setError(describeCodevalancheStudioPtyStartFailure(started.ok ? "pty_start_without_process" : started.error), ownerKey)
      dropUnstartedSession(planned.sessionId)
      // A start the host accepted without naming a process would otherwise
      // keep a shell running with no tab to reach or stop it.
      if (started.ok) await bridge.close(planned.sessionId).catch(() => {})
      return { ok: false, sessionId: planned.sessionId, error: started.error ?? "codevalanche_pty_start_failed" }
    }
    setTabs((current) => applyCodevalancheDesktopPtyStarted(current, {
      sessionId: planned.sessionId,
      pid: started.pid!,
      startedAt: started.startedAt ?? new Date().toISOString(),
    }))
    if (initialInput) {
      // Typed at the shell's first output (its prompt) or, at the latest,
      // after a short wait, never before the PTY exists.
      const sessionId = planned.sessionId
      pendingInitialInputRef.current.set(sessionId, {
        text: initialInput,
        timer: setTimeout(() => writeInitialInputRef.current(sessionId), CODEVALANCHE_STUDIO_PTY_INITIAL_INPUT_FALLBACK_MS),
      })
    }
    return { ok: true, sessionId: planned.sessionId, error: null }
  }, [dropUnstartedSession, setError])
  // `openSession` runs before this callback exists in its own closure, so it
  // reaches it through a ref rather than being re-created on every change.
  const startPlannedSessionRef = useRef(startPlannedSession)
  startPlannedSessionRef.current = startPlannedSession

  const sendInput = useCallback((data: string, expectedSessionId?: string) => {
    const bridge = bridgeRef.current
    const target = resolveCodevalancheDesktopPtyInputTarget(visibleTabsRef.current)
    // Input is dropped rather than buffered when no live session is focused.
    if (!bridge || !target || (expectedSessionId && target !== expectedSessionId) || !data) return
    const epoch = inputEpochRef.current
    const typedIn = conversationKeyRef.current
    const chains = inputWritesRef.current
    const next = (chains.get(target) ?? Promise.resolve()).then(async () => {
      const result = await writeCodevalancheDesktopPtyInput({
        sessionId: target, data, write: (sessionId, chunk) => bridge.write(sessionId, chunk),
        active: () => inputEpochRef.current === epoch && !retiredSessionIdsRef.current.has(target)
          && getCodevalancheDesktopPtySession(tabsRef.current, target)?.status === "running",
      })
      if (!result.ok && inputEpochRef.current === epoch) {
        setError(createCodevalancheStudioPtyNotice("studio.terminal.error.couldNotSend", result.error), typedIn)
      }
    })
    chains.set(target, next)
    const forget = () => { if (chains.get(target) === next) chains.delete(target) }
    void next.then(forget, forget)
  }, [setError])

  const sendResize = useCallback((cols: number, rows: number) => {
    const bridge = bridgeRef.current
    const target = resolveCodevalancheDesktopPtyInputTarget(visibleTabsRef.current)
    if (!bridge || !target) return
    // The shell on screen is resized, which is not always the window's last
    // active one (that may be another conversation's).
    setTabs((current) => {
      const focused = current.activeSessionId === target ? current : { ...current, activeSessionId: target }
      const resized = applyCodevalancheDesktopPtyResize(focused, { cols, rows })
      return resized === focused ? current : { ...resized, activeSessionId: current.activeSessionId }
    })
    void bridge.resize(target, cols, rows)
  }, [])

  const interrupt = useCallback(() => {
    const bridge = bridgeRef.current
    const target = resolveCodevalancheDesktopPtyInputTarget(visibleTabsRef.current)
    if (!bridge || !target) return
    void bridge.interrupt(target)
  }, [])

  const activateTab = useCallback((sessionId: string) => {
    setTabs((current) => setActiveCodevalancheDesktopPtyTab(current, sessionId))
  }, [])

  const closeTab = useCallback(async (sessionId: string) => {
    const bridge = bridgeRef.current
    // Only the session this tab owned is terminated; siblings are untouched.
    // It is closed before its tab goes (1.1.70 Astra #17).
    return closeCodevalancheDesktopPtyTabLiveFirst({
      close: bridge ? (id) => bridge.close(id) : null,
      terminatedSessionId: closeCodevalancheDesktopPtyTab(tabsRef.current, sessionId).terminatedSessionId,
      removeTab: () => {
        const result = closeCodevalancheDesktopPtyTab(tabsRef.current, sessionId)
        // The neighbour that takes over is one of the same conversation's shells.
        const nextActiveSessionId = closeCodevalancheDesktopPtyTab(visibleTabsRef.current, sessionId).tabs.activeSessionId
        setTabs(nextActiveSessionId === result.tabs.activeSessionId
          ? result.tabs
          : { ...result.tabs, activeSessionId: nextActiveSessionId })
        releaseSessionResources(sessionId)
        owners.release([sessionId])
      },
    })
  }, [releaseSessionResources])

  /**
   * Resumes a live session from where this window left off.
   *
   * Deliberately not "replay the scrollback": it asks for the bytes after its
   * cursor, writes only those, and writes the host's notice when the host says
   * history was evicted or the cursor cannot be honoured. A refused resume
   * leaves the cursor untouched, so the next frame is judged against a
   * position the user actually saw.
   */
  const reattachSession = useCallback((sessionId: string): Promise<void> => {
    const pending = replayRequestsRef.current.get(sessionId)
    if (pending) return pending
    cancelSessionResync(sessionId)
    const task = (async () => {
      const bridge = bridgeRef.current
      if (!bridge) return
      const delivery = getDelivery(sessionId)
      const requestCursor = delivery.replayCursor()
      const attachmentEpoch = attachmentEpochsRef.current.get(sessionId) ?? 0
      const response = await bridge.replay(sessionId, requestCursor).catch(() => null)
      if (attachmentEpoch !== (attachmentEpochsRef.current.get(sessionId) ?? 0)) return
      const cursor = cursorsRef.current.get(sessionId) ?? 0
      const applied = applyCodevalancheDesktopPtyReplay(cursor, response)
      // The canonical cursor leaf gives stream data separately; app notices never enter ANSI state.
      const data = response?.ok && response.replay?.toOffset !== null && response.replay
        ? applyCodevalancheDesktopPtyReplayCursor(cursor, response.replay).write : ""
      // What the person is told comes from the outcome, never from the client's English marker text.
      const notice = classifyCodevalancheStudioPtyReplayNotice(applied) ?? undefined
      if (data || notice || applied.nextCursor !== cursor) {
        if (delivery.enqueue({ kind: "replay", data, notice, droppedBytes: applied.missingBytes,
          replayFromOffset: response?.replay?.fromOffset ?? requestCursor, checkpointOffset: response?.replay?.toOffset ?? null,
          fromOffset: Math.max(cursor, response?.replay?.fromOffset ?? cursor), toOffset: applied.nextCursor })) {
          cursorsRef.current.set(sessionId, applied.nextCursor)
          await delivery.flush()
        }
      }
      if (applied.resyncRequired) scheduleSessionResync(sessionId)
    })()
    const finished = task.finally(() => {
      if (replayRequestsRef.current.get(sessionId) !== finished) return
      replayRequestsRef.current.delete(sessionId)
      if (replayAgainRef.current.delete(sessionId)) scheduleSessionResync(sessionId)
    })
    replayRequestsRef.current.set(sessionId, finished)
    return finished
  }, [getDelivery, scheduleSessionResync, cancelSessionResync])
  reattachSessionRef.current = reattachSession

  /**
   * A fresh, empty terminal is taking over this session's display.
   *
   * The cursor describes what is on screen, so a new screen starts at zero and
   * the queued bytes belonging to the old one are dropped: replaying from zero
   * on top of them is exactly the duplication this rewrite removes. Nothing is
   * lost by dropping them - every retained byte comes back in the replay.
   */
  const beginSessionAttachment = useCallback((sessionId: string) => {
    cancelSessionResync(sessionId)
    attachmentEpochsRef.current.set(sessionId, (attachmentEpochsRef.current.get(sessionId) ?? 0) + 1)
    deliveriesRef.current.get(sessionId)?.dispose()
    deliveriesRef.current.delete(sessionId)
    replayRequestsRef.current.delete(sessionId)
    replayAgainRef.current.delete(sessionId)
    cursorsRef.current.set(sessionId, 0)
    missingOutput.forget(sessionId)
  }, [cancelSessionResync])

  /**
   * Adopts every session the host is still running.
   *
   * This is what makes a renderer reload survivable. The main process outlives
   * the window: after a reload the shells are all still there and this window
   * knows nothing about them. Without this pass the tab strip comes back empty
   * while real processes keep running invisibly, and the user's next click on
   * "new terminal" starts a SECOND shell beside the one they were watching.
   *
   * Nothing here is invented. Every field of every restored tab comes off the
   * host's own record, and a record this window cannot attribute produces no
   * tab at all. The shells come back as tabs and nothing else is said: the
   * owner removed the "still running, shown again" line (12 Oct 2026).
   *
   * The replay is deliberately NOT triggered here: the surface calls
   * `beginSessionAttachment` and `reattachSession` when it mounts an xterm for
   * a session, and replaying before a screen exists would either be dropped or
   * repainted a second time.
   */
  const adoptHostSessions = useCallback(async () => {
    const bridge = bridgeRef.current
    if (!bridge) return null
    const askedIn = conversationKeyRef.current
    const ticket = askedIn !== null ? owners.beginClaim(askedIn) : null
    let listed: Awaited<ReturnType<CodevalancheDesktopPtyBridge["list"]>>
    try {
      listed = await bridge.list()
    } finally {
      if (ticket) owners.settleClaim(ticket)
    }
    // The conversation it was asked in, or the one its New task became (E-02).
    const ownerKey = ticket ? owners.resolveClaim(ticket) : null
    const workspaceRoot = input.workspaceRoot
    const directory = resolveCodevalancheDesktopPtyDirectory(listed)
    // f39: this conversation's shells the last run left open come back as tabs, with their output.
    const restored = selectCodevalancheStudioRestorablePtySessions({ ended: directory.ended, shownSessionIds: new Set(tabsRef.current.order),
      ownerOf: owners.ownerOf, ownerKey }).flatMap((record) => restoreCodevalancheStudioEndedPtySession(record) ?? [])
    const restoredIds = owners.markRestored(restored.map((session) => session.sessionId))
    for (const record of directory.ended.filter((ended) => !restoredIds.has(ended.sessionId))) {
      // A directory can fill in an exit missed while the subscription was detached.
      if (!observedExitsRef.current.has(record.sessionId) || record.closedByUser === true) {
        observedExitsRef.current.set(record.sessionId, {
          type: "exit", sessionId: record.sessionId, exitCode: record.exitCode ?? null,
          signal: null, endedAt: record.endedAt ?? new Date().toISOString(), closedByUser: record.closedByUser === true,
        })
      }
      releaseSessionResources(record.sessionId, observedExitsRef.current.get(record.sessionId)!.closedByUser)
    }

    // A shell that belongs to nobody (opened before shells had a conversation,
    // or its record was lost) becomes this conversation's when it runs in this
    // project. One another conversation owns stays that conversation's.
    if (ownerKey !== null) {
      for (const record of directory.live) {
        if (observedExitsRef.current.get(record.sessionId)?.closedByUser) continue
        if (owners.ownerOf(record.sessionId) !== null) continue
        if (!isCodevalancheStudioPtyShellOfProject(record, workspaceRoot, projectId)) continue
        owners.claim(ownerKey, record.sessionId)
      }
    }
    // A different conversation will restore its own ended shells when opened.
    owners.release(closedCodevalancheStudioPtySessionIds(directory.ended))

    const adopted: CodevalancheDesktopPtySession[] = []
    for (const record of directory.live) {
      if (observedExitsRef.current.get(record.sessionId)?.closedByUser) continue
      const session = adoptCodevalancheDesktopPtySession({
        sessionId: record.sessionId,
        // The host's stamp, carried through unchanged. There is no branch here
        // that can supply one, which is why an adopted tab cannot be relabelled.
        owner: record.owner,
        shell: record.shell,
        cwd: record.cwd,
        workspaceRoot: record.workspaceRoot,
        pid: record.pid,
        startedAt: record.startedAt,
        adoptedAt: new Date().toISOString(),
      })
      if (session) adopted.push(session)
    }

    if (adopted.length > 0 || directory.ended.length > 0) {
      setTabs((current) => {
        let next = [...restored, ...adopted].reduce((tabs, session) => addCodevalancheDesktopPtyTab(tabs, session), current)
        for (const event of observedExitsRef.current.values()) {
          next = event.closedByUser ? closeCodevalancheDesktopPtyTab(next, event.sessionId).tabs
            : applyCodevalancheDesktopPtyExit(next, event)
        }
        // Reconciliation is not a deliberate Open New Terminal action.
        const preferred = current.activeSessionId ?? (ownerKey === null ? null : owners.activeOf(ownerKey))
        return preferred && next.sessions[preferred] ? setActiveCodevalancheDesktopPtyTab(next, preferred) : next
      })
    }
    // The caller judges this conversation's shells: another conversation's
    // running shell is not a reason to skip this one's first terminal.
    return { ...directory, live: directory.live.filter((record) => !observedExitsRef.current.has(record.sessionId)
      && (ownerKey === null || owners.ownerOf(record.sessionId) === ownerKey)) }
  }, [input.workspaceRoot, projectId, releaseSessionResources])

  // Settings' CLI sign-in (lot C, C3; Q21). Only the side panel's instance
  // takes requests, each exactly once, and opens a NEW PowerShell session for
  // it through the same host plan as the + button; the
  // sign-in line is then typed at its prompt. When that session ends (or its
  // tab is closed), `releaseSessionResources` ends the re-check watch.
  const openSessionRef = useRef(openSession)
  openSessionRef.current = openSession
  useEffect(() => {
    if (!input.acceptsCliSignIn) return undefined
    const take = () => {
      const request = takeCodevalancheStudioCliSignInTerminalRequest()
      if (!request) return
      setCliSignInHandledFor(conversationKeyRef.current ?? "")
      void openSessionRef.current("powershell", undefined, { initialInput: `${request.command}\r` })
        .then((outcome) => {
          if (!outcome.ok || !outcome.sessionId) {
            reportCodevalancheStudioCliSignInTerminalFailure(request)
            return
          }
          const watch = watchCodevalancheStudioCliSignIn()
          // Already gone (the CLI exited at once): check now, not at the next focus.
          if (retiredSessionIdsRef.current.has(outcome.sessionId)) watch.end()
          else cliSignInSessionsRef.current.set(outcome.sessionId, watch)
        })
        .catch(() => reportCodevalancheStudioCliSignInTerminalFailure(request))
    }
    take()
    return subscribeCodevalancheStudioCliSignInTerminalRequests(take)
  }, [input.acceptsCliSignIn])

  // Adopt on mount: these sessions are RUNNING. A window that does not ask
  // leaves live shells with no tab and no way for the user to reach or stop
  // them.
  useEffect(() => {
    let active = true
    void adoptHostSessions().then((directory) => {
      if (!active) return
      setInitialAdoption({
        workspaceRoot: input.workspaceRoot,
        status: !directory || directory.unavailable ? "unavailable" : "available",
        // Count the host's live record even if its owner could not be adopted.
        // A refused shell must not be silently duplicated by auto-open.
        liveWorkspaceSession: directory?.live.some((session) => isCodevalancheStudioPtyShellOfProject(
          session,
          input.workspaceRoot,
          projectId,
        )) ?? false,
      })
    }).catch(() => {
      if (!active) return
      setInitialAdoption({ workspaceRoot: input.workspaceRoot, status: "failed", liveWorkspaceSession: false })
      setError(createCodevalancheStudioPtyNotice("studio.terminal.error.couldNotCheck", "pty_list_failed"))
    })
    return () => { active = false }
  }, [adoptHostSessions, input.workspaceRoot, conversationKey, setError])

  useCodevalancheStudioLaunchServerTabs(adoptHostSessions)

  // The shell on screen is the one this conversation shows when it comes back.
  const visibleActiveSessionId = visibleTabs.activeSessionId
  useEffect(() => {
    if (conversationKey !== null && visibleActiveSessionId !== null) {
      owners.rememberActive(conversationKey, visibleActiveSessionId)
    }
  }, [conversationKey, visibleActiveSessionId])

  const sessions = useMemo(() => listCodevalancheDesktopPtyTabs(visibleTabs), [visibleTabs])
  const activeSession = getCodevalancheDesktopPtySession(visibleTabs, visibleTabs.activeSessionId)

  return {
    sessions,
    activeSession,
    activeSessionId: visibleTabs.activeSessionId,
    acceptsInput: resolveCodevalancheDesktopPtyInputTarget(visibleTabs) !== null,
    error,
    outputNotice: visibleTabs.activeSessionId ? outputNotices.get(visibleTabs.activeSessionId) ?? null : null,
    initialAdoption,
    cliSignInHandled: cliSignInHandledFor !== null && cliSignInHandledFor === (conversationKey ?? ""),
    /** The conversation whose shells are on screen; null where shells have none. */
    conversationKey,
    adoptHostSessions,
    openSession,
    reportOpenError,
    sendInput,
    sendResize,
    interrupt,
    activateTab,
    closeTab,
    beginSessionAttachment,
    reattachSession,
    registerWriter,
    flushSession,
  }
}
