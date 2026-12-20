/**
 * Who gets the caret when the first surface becomes usable, and when the boot
 * is allowed to CALL itself interactive.
 *
 * Two decisions, one file, no JSX, so the node suite imports them directly.
 *
 * # Why a focus owner exists at all (mechanism B, C6 §3.B)
 *
 * The composer textarea has no `autoFocus` and never had one: every `focus()`
 * on it lives inside a handler (quote, slash-command, `mod+I`, queue restore).
 * Nothing focused it when the boot gate revealed. Measured on `80319ccec` in
 * Playwright dev: the viewport stopped being `inert` at 1 825 ms and sixty
 * keystrokes sent between 888 ms and 11 125 ms all landed on `document.body`
 * with the box mounted, enabled and empty; the first one that reached the
 * composer was the one after a click. The gate window is bounded, this is not.
 */

/**
 * Whether the boot focus owner should put the caret in the composer.
 *
 * ONCE, and only into an unclaimed document. A dialog, the command palette, the
 * onboarding walk, a rename field or a search box that already has focus is
 * somebody's deliberate destination — stealing from it is the same defect in
 * the other direction. `document.activeElement` is `<body>` (or, in some
 * documents, `null` or the root element) exactly when nothing has claimed it,
 * which is the only case this fires in.
 */
export function shouldCodevalancheStudioComposerTakeBootFocus(input: {
  /** The first surface may take input: not `inert`, identity admitted. */
  readonly interactive: boolean
  /** The ref the container owns is attached to a rendered element. */
  readonly composerMounted: boolean
  /** The same expression the element's `disabled` attribute reads. */
  readonly composerDisabled: boolean
  /** Something other than `<body>`/root/null holds focus right now. */
  readonly focusClaimedElsewhere: boolean
  /** The owner has already handed the caret over for this boot. */
  readonly alreadyTaken: boolean
}): boolean {
  if (input.alreadyTaken) return false
  if (!input.interactive) return false
  if (!input.composerMounted) return false
  if (input.composerDisabled) return false
  return !input.focusClaimedElsewhere
}

/**
 * Whether `studio.interactive` may be reported.
 *
 * THE MILESTONE IS READ FROM THE STATE THAT PERMITS INPUT, never from a
 * narrower one. Before D7 it asserted three facts about the ELEMENT — mounted,
 * not `disabled`, submit gate open for a typed prompt — none of which observes
 * an `inert` ancestor or the cover above it, so the line could be written while
 * every keystroke was still going to `document.body`. Any boot number derived
 * from it (mandate §9, `studioReadyMs`) then undercounted the time to a typable
 * composer by the whole gate window: 1 121 ms in Playwright dev on `80319ccec`,
 * and the account-restore range (4 530-10 740 ms) on a packaged boot.
 *
 * `focusable` is the DOM fact, asked of the element itself rather than derived:
 * it also catches the shell's `isOpening*` wrapper, which is a different
 * `inert` ancestor with the same effect on a keystroke.
 */
export function canReportCodevalancheStudioInteractiveMilestone(input: {
  /** The cover is gone: the picture the boot promised is on screen. */
  readonly revealed: boolean
  /** The first surface may take input. */
  readonly interactive: boolean
  /** The ref the container owns is attached to a rendered element. */
  readonly composerMounted: boolean
  /** The same expression the element's `disabled` attribute reads. */
  readonly composerDisabled: boolean
  /** No `inert` ancestor stands between the document and the element. */
  readonly composerFocusable: boolean
  /** The submit gate, evaluated for a prompt typed at this instant. */
  readonly promptAdmissible: boolean
}): boolean {
  return input.revealed
    && input.interactive
    && input.composerMounted
    && !input.composerDisabled
    && input.composerFocusable
    && input.promptAdmissible
}

/**
 * Whether a read taken ON BEHALF OF the identity may be issued.
 *
 * The model catalog is the first one on a boot (`AgentChatContainer`'s
 * discovery effect). On a packaged boot with a stored account the session
 * endpoint answers GUEST first, the Studio subtree mounts under that answer,
 * and the catalog is fetched for a tenant the shell is in the middle of
 * replacing — the request is wasted at best, and at worst it is the first of
 * the `cross-tenant` refusals `StudioLayoutChrome` already documents.
 *
 * A separate name rather than `identityAdmitted` at the call site, because the
 * RULE is the thing under test: the fence is one boolean today and a second
 * caller must not re-derive it.
 */
export function canRequestCodevalancheStudioIdentityScopedRead(input: {
  readonly identityAdmitted: boolean
}): boolean {
  return input.identityAdmitted
}

type BootReadinessSample = {
  readonly sampleStartedAtMs: number
  readonly sampleEndedAtMs: number
  readonly revealedAtMs: number
  readonly interactiveAtMs: number
  readonly composerMountedAtMs: number
  readonly composerEnabledAtMs: number
  readonly composerFocusableAtMs: number
  readonly promptAdmissibleAtMs: number
}

/** Observed readiness transitions, in the renderer's performance.now clock.
 * A condition that regresses loses its earlier timestamp. These are observation
 * times, not proof of when an asynchronous operation finished. Fixed numeric
 * keys only: no conversation, model, path or prompt data enters the boot log.
 */
export function observeCodevalancheStudioBootReadiness(
  previous: BootReadinessSample | null,
  input: Parameters<typeof canReportCodevalancheStudioInteractiveMilestone>[0],
  nowMs: number,
): BootReadinessSample {
  const empty: BootReadinessSample = {
    sampleStartedAtMs: 0, sampleEndedAtMs: 0,
    revealedAtMs: -1, interactiveAtMs: -1, composerMountedAtMs: -1,
    composerEnabledAtMs: -1, composerFocusableAtMs: -1, promptAdmissibleAtMs: -1,
  }
  if (!Number.isFinite(nowMs) || nowMs < (previous?.sampleEndedAtMs ?? 0)) return previous ?? empty
  const observed = (ready: boolean, old: number | undefined) => ready ? (old !== undefined && old >= 0 ? old : nowMs) : -1
  return {
    sampleStartedAtMs: previous?.sampleStartedAtMs ?? nowMs,
    sampleEndedAtMs: nowMs,
    revealedAtMs: observed(input.revealed, previous?.revealedAtMs),
    interactiveAtMs: observed(input.interactive, previous?.interactiveAtMs),
    composerMountedAtMs: observed(input.composerMounted, previous?.composerMountedAtMs),
    composerEnabledAtMs: observed(!input.composerDisabled, previous?.composerEnabledAtMs),
    composerFocusableAtMs: observed(input.composerFocusable, previous?.composerFocusableAtMs),
    promptAdmissibleAtMs: observed(input.promptAdmissible, previous?.promptAdmissibleAtMs),
  }
}
