/**
 * How a check state LOOKS and SOUNDS — kept out of the components so the two
 * accessibility rules that matter can be tested rather than reviewed.
 *
 * RULE 1: COLOUR IS NEVER THE ONLY CARRIER. Every state gets a distinct word
 * and a distinct shape as well as a distinct tone. A user with deuteranopia,
 * a user on a monochrome display and a user glancing from three feet away all
 * have to be able to tell "connected" from "needs attention", and amber-vs-green
 * carries none of them. The test asserts the words are unique and the shapes
 * are near-unique; the colours are the third channel, not the first.
 *
 * RULE 2: ONLY `satisfied` MAY WEAR A TICK. The check mark is the strongest
 * symbol on the screen and it means one thing. A `skipped` row wearing a
 * hollow tick — which is what every "you can do this later" state drifts
 * towards — is the visual version of the false checkmark this whole feature is
 * built against. The test pins the tick to exactly one state.
 *
 * The screen-reader sentence is built here too, so a row that a sighted user
 * reads as [icon][headline][evidence] is announced as one ordered sentence
 * rather than as four unlabelled fragments in DOM order.
 */

import type {
  CodevalancheOnboardingCheck,
  CodevalancheOnboardingCheckState,
} from "./codevalancheOnboardingChecks.ts"
import type { CodevalancheOnboardingRailEntry } from "./codevalancheOnboardingMachine.ts"
import { getCodevalancheOnboardingStep, type CodevalancheOnboardingStepId } from "./codevalancheOnboardingSteps.ts"
import type { CodevalancheSettingsTranslationKey } from "../../localization/codevalancheSettingsLocaleKeys.ts"

/**
 * Icon names rather than components: this module is imported by tests that run
 * without a DOM, and by the Setup Guide as well as the walk. The component
 * layer maps these five names onto Lucide glyphs.
 */
export type CodevalancheOnboardingStateIcon =
  | "check"
  | "alert"
  | "spinner"
  | "minus"
  | "slash"
  | "x"

export type CodevalancheOnboardingStatePresentation = {
  /** The word. Carries the state on its own, with no colour and no icon. */
  readonly label: string
  /** The same word in the reader's language — what the badge shows. */
  readonly labelKey: CodevalancheSettingsTranslationKey
  /** Tone classes from the shared status vocabulary. */
  readonly toneClass: string
  readonly icon: CodevalancheOnboardingStateIcon
  /** True when the row should be announced as soon as it changes. */
  readonly announce: boolean
}

export const CODEVALANCHE_ONBOARDING_STATE_PRESENTATION: Readonly<
  Record<CodevalancheOnboardingCheckState, CodevalancheOnboardingStatePresentation>
> = {
  // "Done", not "Connected" (Q56, QA night 25 Sep 2026): the word sits beside
  // every kind of step — a privacy note read, a project opened — and
  // "Read and acknowledged — Connected" said nothing a person could use.
  satisfied: {
    label: "Done",
    labelKey: "settings.setup.state.satisfied",
    toneClass:
      "bg-[color-mix(in_srgb,var(--ui-success)_14%,var(--ui-bg-surface))] text-[var(--ui-success)]",
    icon: "check",
    announce: true,
  },
  attention: {
    label: "Needs attention",
    labelKey: "settings.setup.state.attention",
    toneClass:
      "bg-[color-mix(in_srgb,var(--ui-warning)_16%,var(--ui-bg-surface))] text-[var(--ui-warning)]",
    icon: "alert",
    announce: true,
  },
  checking: {
    label: "Checking",
    labelKey: "settings.setup.state.checking",
    toneClass:
      "bg-[color-mix(in_srgb,var(--ui-info)_12%,var(--ui-bg-surface))] text-[var(--ui-info)]",
    icon: "spinner",
    // Deliberately silent. A progress state that announces itself interrupts a
    // screen-reader user mid-sentence to tell them nothing has happened yet.
    announce: false,
  },
  skipped: {
    label: "Skipped",
    labelKey: "settings.setup.state.skipped",
    toneClass: "bg-[var(--codevalanche-neutral-100)] text-[var(--codevalanche-neutral-700)]",
    icon: "minus",
    announce: false,
  },
  unavailable: {
    label: "Unavailable here",
    labelKey: "settings.setup.state.unavailable",
    toneClass: "bg-[var(--codevalanche-neutral-100)] text-[var(--codevalanche-neutral-600)]",
    icon: "slash",
    announce: false,
  },
  error: {
    label: "Could not check",
    labelKey: "settings.setup.state.error",
    // The one tone whose text is pulled toward the primary text colour rather
    // than used raw. `--ui-danger` on its own tinted ground measures 4.32:1 at
    // 11px — under AA — and this is the badge a user most needs to be able to
    // read, because it is the one telling them something is broken. Mixing
    // toward `--ui-text-primary` keeps the hue and inverts with the theme.
    toneClass:
      "bg-[color-mix(in_srgb,var(--ui-danger)_14%,var(--ui-bg-surface))] text-[color-mix(in_srgb,var(--ui-danger)_72%,var(--ui-text-primary))]",
    icon: "x",
    announce: true,
  },
}

export function resolveCodevalancheOnboardingStatePresentation(
  state: CodevalancheOnboardingCheckState,
): CodevalancheOnboardingStatePresentation {
  return CODEVALANCHE_ONBOARDING_STATE_PRESENTATION[state]
}

/**
 * One ordered sentence: which step, what the outcome is, what was concluded,
 * and the measured fact behind it.
 *
 * The measured fact is included because it is the part a screen-reader user
 * would otherwise have to hunt for — it sits in a visually-secondary line that
 * carries the only checkable claim in the row.
 */
export function describeCodevalancheOnboardingCheckForScreenReader(
  check: CodevalancheOnboardingCheck,
  /** The row's own visible words, when the caller has them translated. */
  names?: { readonly stepTitle: string; readonly stateLabel: string },
): string {
  const step = getCodevalancheOnboardingStep(check.stepId)
  const presentation = resolveCodevalancheOnboardingStatePresentation(check.state)
  const parts = [
    names?.stepTitle ?? step.title,
    names?.stateLabel ?? presentation.label,
    check.headline,
    check.detail,
  ]
  if (check.evidenceLine) parts.push(`Observed: ${check.evidenceLine}.`)
  return parts
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => (/[.!?]$/.test(part) ? part : `${part}.`))
    .join(" ")
}

/**
 * The plain title each Setup Guide row carries (Q56, QA night 25 Sep 2026).
 *
 * Rows used to lead with their conclusion ("Read and acknowledged", "Last seen
 * connected, not re-checked") and never said which step they were about. Each
 * row now opens with the thing it checks, in the reader's language.
 */
export const CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS: Readonly<Record<CodevalancheOnboardingStepId, CodevalancheSettingsTranslationKey>> = {
  privacy: "settings.setup.step.privacy.title",
  providers: "settings.setup.step.providers.title",
  local_ai: "settings.setup.step.localAi.title",
  project: "settings.setup.step.project.title",
  first_task: "settings.setup.step.firstTask.title",
  companion: "settings.setup.step.companion.title",
}

/**
 * The rail dot's accessible name.
 *
 * A row of dots is the least accessible progress indicator there is: position
 * is conveyed by pixels and state by fill. Both are restated in words here, so
 * the rail is navigable by keyboard and readable by screen reader without any
 * of its visual language.
 */
export function resolveCodevalancheOnboardingRailEntryLabel(
  entry: CodevalancheOnboardingRailEntry,
  total: number,
): string {
  const state = entry.isCurrent
    ? "current step"
    : entry.isSkipped
      ? "skipped"
      : entry.isCompleted
        ? "done"
        : entry.isVisited
          ? "visited"
          : "not visited yet"
  return `Step ${entry.position} of ${total}: ${entry.title} — ${state}`
}

/**
 * What a keypress in the walk means, decided away from the DOM so it can be
 * tested without one.
 *
 * The two refusals are the whole content of this function, and both come from
 * watching people use carousels:
 *
 *   - a keypress inside a text field, a select or a contenteditable NEVER
 *     navigates. Someone typing a folder path who reaches for the left arrow
 *     mid-word must not be thrown onto the previous slide;
 *   - a keypress carrying a modifier never navigates either, because
 *     Cmd/Ctrl+Arrow is a word-jump, a history move or a window command
 *     somewhere in every host this runs in.
 *
 * `back` is returned even when there is nothing behind the first step; the
 * caller holds `canGoBack` and clamps. Keeping the decision "the user asked to
 * go back" separate from "going back is possible" is what stops this function
 * from needing to know the step index.
 *
 * ENTER IS THE THIRD KEY, AND IT HAS ITS OWN TWO REFUSALS. A three-step walk
 * whose every step ends in one primary button should be finishable without ever
 * reaching for the mouse, and Enter is the key people press for that. It is
 * refused when:
 *
 *   - the target OWNS Enter already (a button, a link, a typing surface). The
 *     browser will activate it, and handling the same keystroke here as well
 *     fires both — on the last slide that finished the walk twice;
 *   - the step's own requirement is not met (`canAdvance: false`). The privacy
 *     disclosure is the one statement in this flow that must be read, and Enter
 *     is exactly the key someone presses without looking. Arrows are unaffected:
 *     they are a deliberate navigation, not a reflex.
 */
export type CodevalancheOnboardingKeyIntent = "forward" | "back" | null

export function resolveCodevalancheOnboardingKeyIntent(event: {
  readonly key: string
  readonly metaKey?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly isTextEntry?: boolean
  /** The target already answers Enter by itself. See `isCodevalancheOnboardingActivationTarget`. */
  readonly isActivation?: boolean
  /** This step's own requirement is satisfied. Absent means "nothing to satisfy". */
  readonly canAdvance?: boolean
}): CodevalancheOnboardingKeyIntent {
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  if (event.key === "Enter") {
    if (event.isActivation) return null
    return event.canAdvance === false ? null : "forward"
  }
  // Checked AFTER Enter on purpose: a checkbox and a radio are `isTextEntry`
  // targets — the arrows belong to them, because arrows move a radio group's
  // selection — but Enter does not. Ticking "Got it" leaves focus on the
  // checkbox, and refusing Enter there would mean the one step with a keyboard
  // requirement is also the one step the keyboard cannot leave.
  if (event.isTextEntry) return null
  if (event.key === "ArrowRight") return "forward"
  if (event.key === "ArrowLeft") return "back"
  return null
}

/** True for the elements whose keystrokes belong to them, not to the carousel. */
export function isCodevalancheOnboardingTextEntryTarget(target: {
  readonly tagName?: string
  readonly isContentEditable?: boolean
} | null | undefined): boolean {
  if (!target) return false
  if (target.isContentEditable) return true
  const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : ""
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
}

/**
 * True for the elements that ANSWER Enter themselves.
 *
 * Buttons and links activate on Enter; a text field, a textarea, a select and a
 * contenteditable all consume it. A checkbox and a radio deliberately do NOT
 * appear here: Enter does nothing to either in any browser, so it is free for
 * the walk to use — which is what lets someone tick "Got it" and press Enter
 * without moving their hand.
 */
export function isCodevalancheOnboardingActivationTarget(target: {
  readonly tagName?: string
  readonly type?: string
  readonly isContentEditable?: boolean
  readonly getAttribute?: (name: string) => string | null
} | null | undefined): boolean {
  if (!target) return false
  if (target.isContentEditable) return true
  const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : ""
  if (tag === "BUTTON" || tag === "A" || tag === "SUMMARY" || tag === "TEXTAREA" || tag === "SELECT") {
    return true
  }
  if (tag === "INPUT") {
    const type = typeof target.type === "string" ? target.type.toLowerCase() : "text"
    return type !== "checkbox" && type !== "radio"
  }
  const role = typeof target.getAttribute === "function" ? target.getAttribute("role") : null
  return role === "button" || role === "link"
}
