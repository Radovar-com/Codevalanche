"use client"

import { useEffect, useRef, useState, type FormEvent, type RefObject, type SetStateAction } from "react"
import { readStudioBootstrapRetryTrace } from "./boot/codevalancheStudioReadRecovery.ts"
import { reportCodevalancheDesktopBootMilestone } from "@/lib/desktop/codevalancheDesktopBootMilestoneClient.ts"
import { reportCodevalancheDesktopStudioInteractiveToSidecar } from "@/lib/desktop/codevalancheDesktopStudioInteractiveClient.ts"
import { reportCodevalancheStudioReady } from "./codevalancheStudioPageHeartbeatModel.ts"
import { useCodevalancheWelcomeScreenSettledAway } from "@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"
import { buildCodevalancheDesktopModelTimingDetail, buildCodevalancheDesktopInteractiveTimingDetail } from "@/lib/desktop/codevalancheDesktopBootRequestTiming.ts"
import { stopCodevalancheDesktopBootRequestTracker } from "@/lib/desktop/codevalancheDesktopBootRequestsInFlight.ts"
import { useCodevalancheStudioFirstSurfaceReadiness } from "./boot/CodevalancheStudioFirstSurfaceReadiness.tsx"
import { admitCodevalancheStudioBootBackgroundReads } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { readAgentChatPersonStops } from "./containers/agentChatReturnedFollowUp.ts"
import { isCodevalancheStudioComposerChoiceKept, planCodevalancheStudioComposerHeldSendRelease, type CodevalancheStudioComposerShownChoice } from "./codevalancheStudioComposerSubmitGate.ts"
import {
  canReportCodevalancheStudioInteractiveMilestone,
  observeCodevalancheStudioBootReadiness,
  shouldCodevalancheStudioComposerTakeBootFocus,
} from "./boot/codevalancheStudioComposerBootFocus.ts"
import { translateCodevalancheStudio } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"

export function useCodevalancheStudioComposerBootMilestones(
  input: Pick<CodevalancheStudioChatPanelProps, "chatInputRef">,
  composerTextareaDisabled: boolean,
  hasSelectedRunnableModel: boolean,
  canSubmitTypedPrompt: boolean,
) {
  const firstSurface = useCodevalancheStudioFirstSurfaceReadiness()

  /**
   * THE COMPOSER FOCUS OWNER (mechanism B).
   *
   * Nothing gave the composer the caret when the boot finished. The textarea
   * has no `autoFocus`, and every other `focus()` on it is inside a handler, so
   * a person who watched the mark disappear and started typing sent keystrokes
   * to `document.body` until they clicked into the box: sixty of them, measured
   * over 11.1 s in Playwright dev on `80319ccec`, with the box mounted, enabled
   * and empty the whole time.
   *
   * It fires on the first commit where the surface may take input, not on the
   * reveal, so the text a fast typist enters while the cover fades is kept
   * rather than dropped. Once, and never into a document somebody else has
   * claimed — a dialog, the palette, the onboarding walk or a rename field that
   * already holds focus is a deliberate destination.
   */
  const bootFocusTakenRef = useRef(false)
  useEffect(() => {
    const element = input.chatInputRef.current
    const active = typeof document === "undefined" ? null : document.activeElement
    if (!shouldCodevalancheStudioComposerTakeBootFocus({
      interactive: firstSurface.interactive,
      composerMounted: element !== null,
      composerDisabled: composerTextareaDisabled,
      focusClaimedElsewhere: active !== null
        && active !== document.body
        && active !== document.documentElement,
      alreadyTaken: bootFocusTakenRef.current,
    })) return
    bootFocusTakenRef.current = true
    element?.focus()
  }, [firstSurface.interactive, composerTextareaDisabled, input.chatInputRef])

  /**
   * THE UPDATE'S PROOF. Studio itself (this panel, never the welcome screen)
   * is revealed, its composer is on screen, no `inert` cover stands above it
   * and the Welcome has decided not to open over it: the shell may call this
   * version healthy. Studio is drawn only from a local read of the projects
   * (the server render, or the client bootstrap), so a failed read never gets
   * here. Unlike `studio.interactive` it
   * waits for neither a runnable model nor a writable conversation, so a Guest
   * with no connection, or an archived conversation, proves a working build too.
   */
  const welcomeSettledAway = useCodevalancheWelcomeScreenSettledAway()
  useEffect(() => {
    const element = input.chatInputRef.current
    if (!firstSurface.revealed || !firstSurface.interactive || element === null) return
    if (element.closest("[inert]") !== null) return
    // The Welcome has decided and is not over Studio (it may still open while undecided).
    if (!welcomeSettledAway) return
    void reportCodevalancheStudioReady()
  })

  /**
   * `selection.authorized` — the second boot milestone the shell cannot see.
   *
   * The fact is not "a catalog arrived": it is that the SELECTED model resolves
   * to a usable connection, which is the same verdict the Send button and the
   * execution routing read (`resolveCodevalancheStudioModelSelection`). Reported
   * from here rather than from the container, which is the panel's own rule for
   * composer state and is a file another lane is restructuring.
   *
   * DECLARED BEFORE the interactivity effect below, and that order is load
   * bearing: two effects in one component run in declaration order, and the
   * submit gate cannot be open without a runnable model, so on the commit where
   * both flip the selection line is written first — which is the edge the boot
   * summary declares between them.
   */
  useEffect(() => {
    if (!hasSelectedRunnableModel) return
    reportCodevalancheDesktopBootMilestone("selection.authorized", buildCodevalancheDesktopModelTimingDetail())
  }, [hasSelectedRunnableModel])

  /**
   * `studio.interactive` — the third, and the one the plan's acceptance names:
   * "the boot is measured to interactivity".
   *
   * Every fact is asserted, none assumed. The textarea is MOUNTED (the ref the
   * container owns is attached to the element rendered below), it is ENABLED
   * (the same expression the element's `disabled` reads), the submit gate is
   * OPEN — so a prompt typed at this instant would be accepted — and, since D7,
   * the surface it sits in ACTUALLY TAKES INPUT: the boot is revealed and no
   * `inert` ancestor stands between the document and the element.
   *
   * Those last two are the correction. The three element facts cannot see an
   * `inert` ancestor, so the line was being written while the cover was still
   * up and every keystroke was going to `document.body` — 1 121 ms of it in
   * Playwright dev on `80319ccec`, and the whole account-restore range
   * (4 530-10 740 ms) on a packaged boot. The milestone is read from the same
   * state that permits input, so it can no longer be the earlier number.
   */
  const bootReadinessSampleRef = useRef<ReturnType<typeof observeCodevalancheStudioBootReadiness> | null>(null)
  const bootReadinessCompleteRef = useRef(false)
  useEffect(() => {
    if (bootReadinessCompleteRef.current) return
    const element = input.chatInputRef.current
    const readiness = {
      revealed: firstSurface.revealed,
      interactive: firstSurface.interactive,
      composerMounted: element !== null,
      composerDisabled: composerTextareaDisabled,
      // The DOM fact, asked of the element rather than derived: it also catches
      // the shell's `isOpening*` wrapper, a different `inert` ancestor with the
      // same effect on a keystroke.
      composerFocusable: element !== null && element.closest("[inert]") === null,
      promptAdmissible: canSubmitTypedPrompt,
    }
    bootReadinessSampleRef.current = observeCodevalancheStudioBootReadiness(
      bootReadinessSampleRef.current, readiness, performance.now(),
    )
    if (!canReportCodevalancheStudioInteractiveMilestone(readiness)) return
    bootReadinessCompleteRef.current = true
    reportCodevalancheDesktopBootMilestone("studio.interactive", buildCodevalancheDesktopInteractiveTimingDetail(
      bootReadinessSampleRef.current,
      undefined,
      { bootHolds: firstSurface.holdTrace, bootRetries: readStudioBootstrapRetryTrace() },
    ))
    // The line above has read the unanswered requests; the boot window is over.
    stopCodevalancheDesktopBootRequestTracker()
    /**
     * THE BOOT'S REQUEST BUDGET OPENS HERE, and nowhere else.
     *
     * This effect is the one place in the product that asserts "a prompt typed
     * at this instant would be accepted". Everything that is not on the path to
     * that fact — the sidebar's cross-workspace read, the runs list, the unread
     * badge, the durable UI state, the runtime inventory, the project files —
     * waits behind the barrier in `lib/ui/codevalancheStudioBackgroundReads.ts`
     * that `StudioLayoutChrome` closed as it rendered on `/studio` (and
     * `CodevalancheStudioShell` too, the only holder a browser-remote Studio
     * has), and this call is what reopens it. On the 0.2.7717 boots those reads were occupying the
     * WebView's six per-host connections while the permission request this
     * milestone depends on waited 0.4-1.8 s between `startTime` and
     * `requestStart`.
     *
     * AFTER the report, not before: `bootRequests` on the line above must
     * describe the boot that happened, not the one this call releases.
     */
    admitCodevalancheStudioBootBackgroundReads()
    // The sidecar's temporary sweep waits for this signal (ceiling 60 s) so it
    // never shares the boot window with the reads the barrier just released.
    reportCodevalancheDesktopStudioInteractiveToSidecar()
  }, [
    firstSurface.revealed,
    firstSurface.interactive,
    firstSurface.holdTrace,
    composerTextareaDisabled,
    canSubmitTypedPrompt,
    input.chatInputRef,
  ])
}

/** SOL-24n 0015: how long a held Send waits for the composer before it says why. */
const CODEVALANCHE_COMPOSER_HELD_SEND_MS = 20_000

/**
 * SOL-24n 0015 (drum-14 on 1.1.74.17): right after a turn the composer reads
 * the model list and the AI app's permission modes again. A Send pressed in
 * those seconds is HELD, with the words in the box, and leaves by itself once
 * the composer can send -- once, through the same form submit, and only to the
 * agent, model and account on screen when it was pressed.
 */
export function useCodevalancheStudioComposerHeldSend(input: {
  workspaceId: string | null
  conversationId: string
  agentPrompt: string
  canSubmitPrompt: boolean
  isRunningAgent: boolean
  isSubmittingPrompt: boolean
  composerFormRef: RefObject<HTMLFormElement | null>
  shownChoice: CodevalancheStudioComposerShownChoice
  readComposerSubmitBlock: (promptText: string) => { wait?: boolean } | null
  explainComposerSubmitBlock: (promptText: string) => string | null
  onComposerValidationError: (message: string) => void
  pendingAttachments: readonly { readonly localId: string; readonly status: string }[]
}): (promptText: string | null) => boolean {
  const [heldSend, setHeldSend] = useState<{ text: string; conversationId: string; since: number; files: string[]; stops: number; shown: CodevalancheStudioComposerShownChoice } | null>(null)
  const files = input.pendingAttachments.filter((file) => file.status !== "error").map((file) => file.localId)
  // Every Stop of this conversation counts: the goal card's, Force stop, another window's.
  const stops = readAgentChatPersonStops(`${input.workspaceId ?? ""}:${input.conversationId}`)
  function holdComposerSend(promptText: string | null): boolean {
    // Stop: what was pressed before it never leaves after it.
    if (promptText === null) { setHeldSend(null); return false }
    if (!input.readComposerSubmitBlock(promptText)?.wait) return false
    // Pressed again, it is for what the screen shows now; its wait and its files are still the first one's.
    setHeldSend((current) => ({ ...(current?.text === promptText && current.conversationId === input.conversationId && current.stops === stops ? current
      : { text: promptText, conversationId: input.conversationId, since: Date.now(), files, stops }), shown: input.shownChoice }))
    return true
  }
  const heldSendReleaseRef = useRef<() => void>(() => undefined)
  heldSendReleaseRef.current = () => {
    if (!heldSend) return
    if (heldSend.conversationId === input.conversationId && heldSend.stops !== stops) { setHeldSend(null); return }
    const plan = planCodevalancheStudioComposerHeldSendRelease({
      // Uploads keep their local ID. A later addition, like a removal, needs a fresh Send.
      heldFileLost: heldSend.files.length !== files.length || heldSend.files.some((id) => !files.includes(id)),
      heldText: heldSend.text, heldConversationId: heldSend.conversationId, conversationId: input.conversationId,
      agentPrompt: input.agentPrompt, canSubmitPrompt: input.canSubmitPrompt, isRunningAgent: input.isRunningAgent,
      isSubmittingPrompt: input.isSubmittingPrompt, block: input.readComposerSubmitBlock(input.agentPrompt),
      heldForMs: Date.now() - heldSend.since, holdLimitMs: CODEVALANCHE_COMPOSER_HELD_SEND_MS,
      choiceKept: isCodevalancheStudioComposerChoiceKept(heldSend.shown, input.shownChoice),
    })
    if (plan === "drop") { setHeldSend(null); return }
    if (plan === "submit") {
      setHeldSend(null)
      input.composerFormRef.current?.requestSubmit()
      return
    }
    if (plan === "hold") return
    setHeldSend(null)
    const why = plan === "choose" ? translateCodevalancheStudio("studio.composer.submit.chooseModelAgain") : input.explainComposerSubmitBlock(input.agentPrompt)
    if (why) input.onComposerValidationError(why)
  }
  useEffect(() => { heldSendReleaseRef.current() })
  // Every render looks (above); the only thing a render cannot bring is the end of the wait,
  // so one timer at that moment, not a 500 ms clock (drumul zilei, 28 Nov 2026).
  useEffect(() => {
    if (!heldSend) return
    const timer = setTimeout(() => heldSendReleaseRef.current(), Math.max(0, heldSend.since + CODEVALANCHE_COMPOSER_HELD_SEND_MS + 50 - Date.now()))
    return () => clearTimeout(timer)
  }, [heldSend])
  return holdComposerSend
}

/** Owns the slash-command trigger state bound to the active command scope. */
export function useCodevalancheStudioBoundSlashTrigger<TTrigger>(input: {
  commandBinding: string
  currentCommandBindingRef: RefObject<string>
  isRunningAgent: boolean
  commandHarnessId: string | null
  requestCatalog: () => void
  expireCatalog: () => void
}) {
  const [slashCommandTrigger, setSlashCommandTrigger] = useState<TTrigger | null>(null)
  const [slashCommandActiveIndex, setSlashCommandActiveIndex] = useState(0)
  const slashRequestBindingRef = useRef<string | null>(null)
  function setBoundSlashCommandTrigger(value: SetStateAction<TTrigger | null>) {
    const next = typeof value === "function" ? (value as (prev: TTrigger | null) => TTrigger | null)(slashCommandTrigger) : value
    const wasOpen = slashCommandTrigger !== null && slashRequestBindingRef.current === input.currentCommandBindingRef.current
    slashRequestBindingRef.current = next ? input.currentCommandBindingRef.current : null
    // A request belongs to an explicit opening, not each edit of an open query: fresh reuses, in flight joins.
    if (next && !wasOpen) input.requestCatalog()
    setSlashCommandTrigger(next)
  }
  const commandMenuRequested = slashCommandTrigger !== null && slashRequestBindingRef.current === input.commandBinding
  useEffect(() => {
    slashRequestBindingRef.current = null
    setSlashCommandTrigger(null)
    setSlashCommandActiveIndex(0)
  }, [input.commandBinding])
  // A run's system/init list joins the next opening (R3 D6b): once Claude is idle the held list is a generation behind.
  const { expireCatalog } = input
  useEffect(() => {
    if (!input.isRunningAgent && input.commandHarnessId === "claude-code") expireCatalog()
  }, [input.isRunningAgent, input.commandHarnessId, expireCatalog])
  return {
    slashCommandTrigger,
    setBoundSlashCommandTrigger,
    slashCommandActiveIndex,
    setSlashCommandActiveIndex,
    commandMenuRequested,
  }
}

/** Leaves plan mode, fills the composer with the implementation request, and submits on the next frame. */
export async function executeCodevalancheStudioPlanImplementation<TPermission, TSubmission>(input: {
  permission: TPermission | null
  composerFormRef: RefObject<HTMLFormElement | null>
  chatInputRef: RefObject<HTMLTextAreaElement | null>
  agentPrompt: string
  body: string
  onSelectNativePermission: (permission: TPermission) => void
  onChangeAgentPrompt: (next: string) => void
  buildSubmission: () => TSubmission
  onRunAgentLoop: (event: FormEvent<HTMLFormElement>, submission: TSubmission) => unknown
}) {
  const form = input.composerFormRef.current
  if (!input.permission || !form?.isConnected) return
  input.onSelectNativePermission(input.permission)
  const textarea = input.chatInputRef.current
  if (textarea) textarea.value = input.body
  input.onChangeAgentPrompt(input.body)
  await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()))
  if (input.composerFormRef.current !== form || !form.isConnected || (input.chatInputRef.current?.value ?? input.body) !== input.body) return
  await input.onRunAgentLoop({ preventDefault() {} } as FormEvent<HTMLFormElement>, input.buildSubmission())
}

/** Projects the current chat model and permission state for recipe pin validation. */
export function resolveCodevalancheStudioRecipeContext(input: {
  selectedChatModel: { id: string; modelChoice?: { harnessId?: string | null } | null } | null | undefined
  selectedChatModelId: string | null | undefined
  nativePermissionPolicyReady: boolean | undefined
  nativePermission: { value: string } | null | undefined
  hasSelectedRunnableModel: boolean
  orderedChatModelOptions: readonly {
    id: string
    storedOnly?: boolean
    harnessBindingUnavailable?: boolean
    localLaunch?: string | null
    modelChoice?: { harnessId?: string | null } | null
  }[]
}) {
  return {
    modelId: input.selectedChatModel?.id ?? input.selectedChatModelId ?? "",
    harnessId: input.selectedChatModel?.modelChoice?.harnessId ?? "",
    permissionValue: input.nativePermissionPolicyReady ? input.nativePermission?.value ?? null : null,
    models: (input.hasSelectedRunnableModel
      ? input.orderedChatModelOptions.filter(option => !option.storedOnly && !option.harnessBindingUnavailable && option.localLaunch !== "not_admitted")
      : []).map(option => ({ id: option.id, harnessId: option.modelChoice?.harnessId ?? "" })),
  }
}
