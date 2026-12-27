/**
 * What the first-run dictation invitation says, when it may appear, and what it
 * is allowed to promise.
 *
 * THE DEFECT THIS PREVENTS. A composer that renders nothing where the
 * microphone would be teaches the user that Codevalanche cannot dictate. They never
 * find the Settings section that would have given them a free, offline engine,
 * because no pixel on the screen ever pointed at it. The feature exists, costs
 * them nothing, and is invisible — which is indistinguishable from not shipping
 * it.
 *
 * THE COPY LIVES HERE, NOT IN THE DIALOG, FOR ONE REASON THAT IS NOT TIDINESS.
 * The size is a promise. It is read from the catalog entry Codevalanche will
 * actually download, so the number in the invitation and the number under the
 * progress bar cannot drift apart. A hand-written "about half a gigabyte" next
 * to a 574 MB download is the first thing a user would catch the product lying
 * about, and they would be right to stop believing the next number too.
 *
 * NOTHING HERE CLAIMS ACCURACY. Whisper mishears names, acronyms and crosstalk
 * like every other recogniser. A first-run promise that the product breaks in
 * the first minute costs more trust than saying nothing would have, so the
 * accuracy line sets an expectation and names the escape hatch instead.
 */

import {
  CODEVALANCHE_VOICE_DEFAULT_MODEL_ID,
  CODEVALANCHE_VOICE_MODEL_VARIANTS,
  isCodevalancheVoiceModelInstallable,
  type CodevalancheVoiceModelVariant,
} from "../../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import type { CodevalancheComposerVoiceAffordance } from "./codevalancheComposerVoiceModel.ts"
import { localizeCodevalancheVoiceGate, localizeCodevalancheVoiceVariant } from "../../../lib/localization/codevalancheVoiceVariantCopy.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

// ---------------------------------------------------------------------------
// When the microphone invites an install
// ---------------------------------------------------------------------------

/**
 * What the composer's microphone should do right now.
 *
 * `install` and `none` are the two halves of what the affordance calls
 * `hidden`, and they need opposite UI. One is an engine the user could have in
 * a couple of clicks; the other is a route that will never be able to hear —
 * and for that second one there is genuinely nothing to render, because every
 * control Codevalanche could draw would be a control the user cannot act on.
 */
export type CodevalancheVoiceInstallInvitation =
  /** An engine is resolved. The microphone records, as it always did. */
  | { readonly kind: "record" }
  /** No engine, but one is a download away. `reason` is the blocker verbatim. */
  | { readonly kind: "install"; readonly reason: string }
  /** No engine and no install that would help. Render nothing at all. */
  | { readonly kind: "none"; readonly reason: string }

/**
 * The single place that decides whether an install invitation is legal.
 *
 * THIS IS THE GATE THAT KEEPS THE DIALOG AWAY FROM USERS WHO ALREADY HAVE AN
 * ENGINE. Any affordance that is not `hidden` means the engine resolution
 * produced a real engine (or a blocker the user clears elsewhere, such as
 * choosing a project), and offering to install a second one there is a modal
 * interrupting somebody who asked for nothing.
 */
export function resolveCodevalancheVoiceInstallInvitation(
  affordance: CodevalancheComposerVoiceAffordance,
): CodevalancheVoiceInstallInvitation {
  if (affordance.state !== "hidden") {
    return { kind: "record" }
  }
  return affordance.offerLocalInstall
    ? { kind: "install", reason: affordance.disabledReason }
    : { kind: "none", reason: affordance.disabledReason }
}

// ---------------------------------------------------------------------------
// "Not now", remembered
// ---------------------------------------------------------------------------

export const CODEVALANCHE_VOICE_INSTALL_PROMPT_STORAGE_KEY =
  "codevalanche.voice.install-invitation.dismissed"

/** The two `Storage` methods used here, so a test never needs a browser. */
export type CodevalancheVoiceInstallPromptStorage = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export type CodevalancheVoiceInstallPromptMemory = {
  wasDismissed(): boolean
  rememberDismissal(): void
}

/**
 * Reads session storage off an injected scope, defensively.
 *
 * Touching `sessionStorage` THROWS rather than returning null in a hardened
 * webview and under some privacy modes, and the throw happens on property
 * access, before any method call. A component that reads it inline dies during
 * render for a preference that was never load-bearing.
 */
export function resolveCodevalancheVoiceInstallPromptStorage(
  scope: unknown,
): CodevalancheVoiceInstallPromptStorage | null {
  try {
    const storage = (scope as { sessionStorage?: unknown } | null | undefined)?.sessionStorage
    const candidate = storage as CodevalancheVoiceInstallPromptStorage | undefined
    if (typeof candidate?.getItem === "function" && typeof candidate.setItem === "function") {
      return candidate
    }
  } catch {
    // A scope that refuses to hand over storage is a scope with no memory.
  }
  return null
}

/**
 * Remembers a "Not now" for exactly as long as this session lasts.
 *
 * SESSION STORAGE, DELIBERATELY, NOT LOCAL STORAGE. A user who declined once in
 * March should be told again in April — the engine is free and their reason for
 * declining ("not right now, I am mid-thought") almost never survives a
 * restart. A permanent dismissal quietly retires the feature for that install.
 *
 * The in-memory fallback keeps the behaviour identical inside a single mount
 * when storage is unavailable, which is the only window that matters for a
 * control the user is looking at.
 */
export function createCodevalancheVoiceInstallPromptMemory(
  storage: CodevalancheVoiceInstallPromptStorage | null = null,
): CodevalancheVoiceInstallPromptMemory {
  let dismissedInMemory = false
  return {
    wasDismissed() {
      if (dismissedInMemory) return true
      try {
        return storage?.getItem(CODEVALANCHE_VOICE_INSTALL_PROMPT_STORAGE_KEY) === "true"
      } catch {
        return false
      }
    },
    rememberDismissal() {
      dismissedInMemory = true
      try {
        storage?.setItem(CODEVALANCHE_VOICE_INSTALL_PROMPT_STORAGE_KEY, "true")
      } catch {
        // A quota or privacy refusal must not lose the click; the in-memory
        // flag above already carries this mount.
      }
    },
  }
}

/**
 * Why a dismissal never hides the door.
 *
 * "Do not nag again" and "must always be reachable from the microphone" read
 * like a contradiction, and collapsing them the wrong way produces one of two
 * shipped defects: a modal that reappears every time the user glances at the
 * composer, or a microphone that silently does nothing forever because of one
 * click the user has long forgotten.
 *
 * They are not in conflict once the trigger is part of the question. Codevalanche
 * may stop OFFERING after a dismissal; it may never stop ANSWERING. An explicit
 * press of the microphone is the user asking, and the answer is always the
 * dialog.
 */
export function shouldOpenCodevalancheVoiceInstallDialog(input: {
  readonly invitation: CodevalancheVoiceInstallInvitation
  readonly trigger: "explicit" | "automatic"
  readonly wasDismissed: boolean
}): boolean {
  if (input.invitation.kind !== "install") return false
  return input.trigger === "explicit" || !input.wasDismissed
}

// ---------------------------------------------------------------------------
// The copy
// ---------------------------------------------------------------------------

export type CodevalancheVoiceInstallDialogPoint = {
  readonly id: "local" | "offline" | "languages" | "private"
  readonly text: string
}

export type CodevalancheVoiceInstallDialogCopy = {
  readonly title: string
  readonly lead: string
  readonly points: readonly CodevalancheVoiceInstallDialogPoint[]
  /** The catalog entry this invitation is about. `null` when none is registered. */
  readonly variantId: string | null
  readonly variantLabel: string | null
  /** Exact, from the catalog. `null` rather than a guess when unknown. */
  readonly downloadSizeLine: string | null
  /** The catalog's own note, quoted rather than paraphrased into a claim. */
  readonly languageNote: string | null
  /** Named whenever this engine cannot be installed. Never a generic string. */
  readonly blockedReason: string | null
  readonly accuracyNote: string
  readonly primaryActionLabel: string
  readonly secondaryActionLabel: string
}

/**
 * The entry a first-run user should be told about.
 *
 * `recommended` first, then the declared default, then whatever exists. The
 * chain matters because the number this returns is the number shown on screen:
 * falling back to "the first one" silently would advertise a 1.08 GB download
 * to someone Codevalanche intends to give a 574 MB one.
 */
export function selectCodevalancheVoiceInstallDialogVariant(
  variants: readonly CodevalancheVoiceModelVariant[] = CODEVALANCHE_VOICE_MODEL_VARIANTS,
): CodevalancheVoiceModelVariant | null {
  return (
    variants.find((variant) => variant.recommended) ??
    variants.find((variant) => variant.id === CODEVALANCHE_VOICE_DEFAULT_MODEL_ID) ??
    variants[0] ??
    null
  )
}

function codevalancheVoiceInstallDialogPoints(): readonly CodevalancheVoiceInstallDialogPoint[] {
  return [
  {
    id: "local",
    text: studioT("studio.remaining.voice.freePoint"),
  },
  {
    id: "offline",
    text: studioT("studio.remaining.voice.offlinePoint"),
  },
  {
    id: "languages",
    text: studioT("studio.remaining.voice.languagesPoint"),
  },
  {
    id: "private",
    text: studioT("studio.remaining.voice.privatePoint"),
  },
  ]
}

/**
 * Assembles the invitation for one catalog entry.
 *
 * `blockedReason` is the fail-closed half of the catalog surfacing here rather
 * than only in Settings: an entry whose checksum nobody has captured cannot be
 * downloaded, and sending a hopeful user to a Settings panel that will refuse
 * them — without ever saying so — is how a first run ends in a shrug.
 */
export function buildCodevalancheVoiceInstallDialogCopy(
  variant: CodevalancheVoiceModelVariant | null = selectCodevalancheVoiceInstallDialogVariant(),
): CodevalancheVoiceInstallDialogCopy {
  const gate = variant === null ? null : isCodevalancheVoiceModelInstallable(variant)
  const shown = variant === null ? null : localizeCodevalancheVoiceVariant(variant)
  return {
    title: studioT("studio.remaining.voice.title"),
    lead: studioT("studio.remaining.voice.lead"),
    points: codevalancheVoiceInstallDialogPoints(),
    variantId: variant?.id ?? null,
    variantLabel: shown?.label ?? null,
    downloadSizeLine:
      variant === null
        ? null
        : studioT("studio.remaining.voice.downloadSize", { size: variant.approximateSizeLabel }),
    languageNote: shown?.languageNotes ?? null,
    blockedReason:
      variant === null
        ? studioT("studio.remaining.voice.noEngine")
        : localizeCodevalancheVoiceGate(gate?.code ?? null),
    accuracyNote: studioT("studio.remaining.voice.accuracyNote"),
    primaryActionLabel: studioT("studio.remaining.voice.openSettings"),
    secondaryActionLabel: studioT("studio.remaining.voice.notNow"),
  }
}
