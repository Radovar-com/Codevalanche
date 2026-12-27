/**
 * The speech-model catalog: which engines a user can install, and how big.
 *
 * WHY THIS IS A SEPARATE CATALOG AND NOT AN ENTRY IN THE EXISTING ONE.
 * `codevalancheDesktopLocalAiCatalog.ts` is the TEXT-model catalog, and it feeds the
 * composer's model picker. A Whisper GGML added there would inherit the whole
 * download machinery for free — and would also appear in the list of models a
 * user can chat with, which is nonsense: you cannot hold a conversation with a
 * speech recogniser. The download plumbing is worth reusing; the registry is
 * not, because the registry is what the picker enumerates.
 *
 * So this file mirrors the SHAPE the download orchestrator needs (repo, file,
 * size, digest) and keeps its own population.
 *
 * ---------------------------------------------------------------------------
 * WHY THERE ARE THREE, AND NOT ONE.
 *
 * A single "best" model is a bet that every user's language behaves like the
 * benchmark language. It does not. Whisper's accuracy varies enormously by
 * language, and the tier that is comfortable on a workstation is unusable on a
 * thin laptop. So the user gets a default that is right for most people, and a
 * real choice when the default disappoints them — which for a speaker of a
 * less-resourced language it will.
 *
 * ONLY MEASURED NUMBERS APPEAR IN `languageNotes`. Where Codevalanche has a cited
 * word-error rate it is shown with its source; where it does not, the field
 * says so rather than repeating a vendor's adjective. A table of marketing
 * claims that looks like a table of measurements is worse than no table.
 * ---------------------------------------------------------------------------
 */

/**
 * Whether the artifact digest has been captured from the source repository.
 *
 * FAIL-CLOSED, DELIBERATELY. The install path verifies downloaded bytes against
 * `sha256` before promoting them, so an entry whose digest nobody has captured
 * MUST NOT be installable — shipping a placeholder digest, or skipping the
 * check "until we capture it", turns a multi-GB download from an untrusted CDN
 * into an unverified binary on the user's disk. `scripts/capture-codevalanche-voice-
 * model-digests.mjs` fills these in; until it has run for an entry, that entry
 * is visible in Settings and refuses to install, naming why.
 */
export type CodevalancheVoiceModelDigestStatus = "captured" | "uncaptured"

export type CodevalancheVoiceModelVariant = {
  readonly id: string
  readonly label: string
  /** One line, in the user's terms, about who should pick this. */
  readonly summary: string
  readonly repo: string
  readonly file: string
  readonly sizeBytes: number
  readonly approximateSizeLabel: string
  /** `null` until captured. See `CodevalancheVoiceModelDigestStatus`. */
  readonly sha256: string | null
  readonly digestStatus: CodevalancheVoiceModelDigestStatus
  /** Only cited measurements, or an explicit statement that none exist. */
  readonly languageNotes: string
  /** Rough speed relative to real time on a mid-range CPU, for expectations. */
  readonly speedNote: string
  readonly recommended: boolean
}

/**
 * Digests and sizes were CAPTURED, not estimated.
 *
 * Every `sha256`/`sizeBytes` pair below came from one run of
 * `scripts/capture-codevalanche-voice-model-digests.mjs` against the Hugging Face LFS
 * pointer for that artifact (a few-hundred-byte text file at `raw/main`, never
 * the multi-GB blob).
 *
 * THE TWO FIELDS MUST COME FROM THE SAME RUN. The transfer checks the byte
 * count against `sizeBytes` before it checks the digest, so a hand-edited size
 * beside a captured digest refuses every download with a size mismatch and the
 * refusal blames the network. An earlier revision of this file carried round
 * approximations under a comment claiming they were exact — they were not, and
 * that claim is the reason this paragraph exists.
 *
 * `approximateSizeLabel` MUST equal what the Settings byte formatter prints for
 * `sizeBytes`, and a unit test pins the pair. Codevalanche formats decimally
 * (÷1000²) throughout, so a label written in the binary convention would read
 * "547 MB" beside a progress bar counting to 574 MB, leaving the user to decide
 * which of the two numbers their download is actually following.
 */
export const CODEVALANCHE_VOICE_MODEL_VARIANTS: readonly CodevalancheVoiceModelVariant[] = [
  {
    id: "whisper-large-v3-turbo-q5",
    label: "Balanced",
    summary: "The best speed-to-accuracy trade-off. Start here.",
    repo: "ggerganov/whisper.cpp",
    file: "ggml-large-v3-turbo-q5_0.bin",
    sizeBytes: 574_041_195,
    approximateSizeLabel: "574 MB",
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    digestStatus: "captured",
    languageNotes:
      "99 languages. Romanian measured at 8.24% word-error rate for the large-v3 family (FLEURS, arXiv:2509.14128).",
    speedNote: "Roughly 4–8× faster than the accuracy model on CPU.",
    recommended: true,
  },
  {
    id: "whisper-large-v3-q5",
    label: "Most accurate",
    summary: "Slower, and worth it when the balanced model keeps missing words.",
    repo: "ggerganov/whisper.cpp",
    file: "ggml-large-v3-q5_0.bin",
    sizeBytes: 1_081_140_203,
    approximateSizeLabel: "1.08 GB",
    sha256: "d75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1",
    digestStatus: "captured",
    languageNotes:
      "99 languages. Romanian measured at 8.24% word-error rate (FLEURS, arXiv:2509.14128).",
    speedNote: "Roughly 2–5× slower than real time on a mid-range CPU.",
    recommended: false,
  },
  {
    id: "whisper-small-q5",
    label: "Light",
    summary: "For older machines, or when disk space matters more than accuracy.",
    repo: "ggerganov/whisper.cpp",
    file: "ggml-small-q5_1.bin",
    sizeBytes: 190_085_487,
    approximateSizeLabel: "190 MB",
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
    digestStatus: "captured",
    languageNotes:
      "99 languages, noticeably weaker outside the best-resourced ones. No Codevalanche-verified Romanian measurement for this size.",
    speedNote: "Comfortably faster than real time on almost any machine.",
    recommended: false,
  },
]

export const CODEVALANCHE_VOICE_DEFAULT_MODEL_ID = "whisper-large-v3-turbo-q5"

export function findCodevalancheVoiceModelVariant(id: string): CodevalancheVoiceModelVariant | null {
  return CODEVALANCHE_VOICE_MODEL_VARIANTS.find((variant) => variant.id === id) ?? null
}

/** Why an entry may not be downloaded: the code the engine refuses with (`voice/model_store.rs`), never a sentence. */
type CodevalancheVoiceModelGateCode = "digest-uncaptured"

/**
 * Whether this entry may be downloaded at all.
 *
 * The one gate that must never become advisory: without a captured digest the
 * downloaded bytes cannot be verified, and an unverifiable multi-GB artifact
 * from a public CDN is not something to promote onto a user's disk.
 */
export function isCodevalancheVoiceModelInstallable(
  variant: CodevalancheVoiceModelVariant,
): { readonly installable: boolean; readonly code: CodevalancheVoiceModelGateCode | null } {
  if (variant.digestStatus !== "captured" || !variant.sha256) {
    return { installable: false, code: "digest-uncaptured" }
  }
  return { installable: true, code: null }
}

// ---------------------------------------------------------------------------
// The install/status wire contract, shared by the route and every surface.
// ---------------------------------------------------------------------------

export type CodevalancheVoiceInstallPhase =
  | "absent"
  | "queued"
  | "downloading"
  | "verifying"
  | "installed"
  | "failed"

export type CodevalancheVoiceInstallJob = {
  readonly modelId: string
  readonly phase: CodevalancheVoiceInstallPhase
  readonly receivedBytes: number
  readonly totalBytes: number
  readonly percent: number
  readonly bytesPerSecond: number | null
  readonly etaSeconds: number | null
  /** Present only in `failed`. Names the actual cause, never a generic string. */
  readonly error: string | null
  /** True when a partial file exists that a retry would continue from. */
  readonly resumable: boolean
}

export type CodevalancheVoiceInstalledModel = {
  readonly modelId: string
  readonly sizeBytes: number
  readonly installedAt: string
}

/**
 * Everything a surface needs to render the dictation section without asking a
 * second question. One payload, one round trip — a Settings panel that fetches
 * status, then jobs, then availability renders three different half-truths
 * while they land.
 */
export type CodevalancheVoiceStatusPayload = {
  readonly localEngine?: { readonly available: boolean; readonly label: string | null; readonly reason: string | null }
  readonly ok: true
  /** Can dictation run right now, and through what. */
  readonly available: boolean
  readonly engineLabel: string | null
  readonly engineKind: "local" | "provider" | null
  /** Why not, when `available` is false. Actionable, never generic. */
  readonly unavailableReason: string | null
  readonly variants: readonly CodevalancheVoiceModelVariant[]
  readonly installed: readonly CodevalancheVoiceInstalledModel[]
  readonly jobs: readonly CodevalancheVoiceInstallJob[]
  /**
   * The variant that is LOADED. `null` when the engine is not running — which
   * includes the installed-but-stopped case, so a stopped engine is never
   * rendered as "in use".
   */
  readonly activeModelId: string | null
  /** Whether a provider route is reachable, independent of the local engine. */
  readonly providerRouteAvailable: boolean
  /**
   * Where the voice goes right now for the route asked about, or `null` when
   * nothing can take it. Plain words for this live in the surfaces; this is
   * the fact they are drawn from.
   */
  readonly destination?: "local" | "groq" | "openai" | null
  /** Why nothing can take the voice, as a code; `null` when something can. */
  readonly unavailableCode?: import("./codevalancheVoiceTranscriptionContract.ts").CodevalancheVoiceUnavailableCode | null
  /**
   * Which of the user's own cloud keys this machine holds. Never the key; only
   * whether one is there, so Settings can offer the fallback only when it
   * could actually do something.
   */
  readonly cloudKeys?: { readonly groq: boolean; readonly openai: boolean }
  /**
   * The local engine's residency, READ without starting it (plan Lot 6 item 4).
   * `installed-stopped` is the state that could not be reported before, because
   * the status read started the engine in order to answer.
   */
  readonly localEngineResidency?:
    | "running"
    | "installed-stopped"
    | "not-installed"
    | "no-binary"
    | "external"
  /**
   * The durable choice, loaded or not. Distinct from `activeModelId` so a
   * surface can say WHICH engine is stopped rather than only that one is.
   */
  readonly selectedModelId?: string | null
}

export type CodevalancheVoiceInstallAction =
  | { readonly action: "install"; readonly modelId: string; readonly confirmationToken: string }
  | { readonly action: "cancel"; readonly modelId: string }
  | { readonly action: "remove"; readonly modelId: string; readonly confirmationToken: string }
  | { readonly action: "activate"; readonly modelId: string }
  /**
   * Load the weights NOW, so the first phrase does not pay for it. The explicit
   * half of the plan's Lot 6 item 4: a status read can no longer start the
   * engine, so the user who wants it resident asks for it.
   */
  | { readonly action: "prewarm"; readonly modelId: string }
  /**
   * Unload the engine this process started. Names no model on purpose — it stops
   * what is running, never a pid a caller guessed at.
   */
  | { readonly action: "stop" }

/**
 * Explicit-consent tokens, matching the existing local-AI route's pattern.
 *
 * A multi-hundred-megabyte download and an irreversible delete are both actions
 * a user must have actually asked for. The token is the surface's proof that a
 * human clicked, rather than a stray re-render firing a POST.
 */
export const CODEVALANCHE_VOICE_MODEL_DOWNLOAD_CONFIRMATION_TOKEN =
  "codevalanche-voice-model-download-confirmed"
export const CODEVALANCHE_VOICE_MODEL_REMOVE_CONFIRMATION_TOKEN =
  "codevalanche-voice-model-remove-confirmed"

/** The dictation block's DOM anchor, so a caller can scroll straight to it. */
export const CODEVALANCHE_VOICE_SETTINGS_SECTION_ID = "codevalanche-settings-dictation"

/**
 * Settings is a DIALOG, not a page — which is why there is no href here.
 *
 * THE DEFECT THIS PREVENTS. The obvious link is
 * `/studio/settings#codevalanche-settings-dictation`, and it is silently broken:
 * `app/studio/settings/page.tsx` exists only to redirect old bookmarks back to
 * `/studio`, and it drops the fragment on the way. A user who clicked "Set up
 * dictation" would land on the studio with the dialog shut and nothing
 * explaining what happened — the worst kind of dead end, because it looks like
 * the click simply did nothing.
 *
 * The real mechanism is a window event the studio shell listens for. Voice is
 * a top-level Settings section, so opening it selects that section and then
 * scrolls to the dictation anchor above.
 */
export const CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT = "codevalanche-studio-open-settings"

/**
 * Must stay one of the shell's known sections. An unrecognised value does not
 * throw — the shell quietly falls back to "general", which would open Settings
 * to the wrong place and look like a bug in the dictation feature.
 */
export const CODEVALANCHE_VOICE_SETTINGS_DIALOG_SECTION = "voice"

/**
 * Opens Settings at the dictation block.
 *
 * The scroll is deferred rather than immediate: the section mounts lazily, so
 * at dispatch time the anchor does not exist yet and `scrollIntoView` would be
 * a no-op on `null`. Retrying briefly is what makes the link land on the block
 * instead of the top of a long settings page — and giving up quietly after a
 * few attempts is correct, because the section IS open by then either way.
 */
export function openCodevalancheVoiceSettings(
  scope: {
    dispatchEvent?: (event: Event) => boolean
    document?: { getElementById(id: string): { scrollIntoView(options?: unknown): void } | null }
    setTimeout?: (handler: () => void, timeout: number) => unknown
  } = globalThis as never,
): void {
  scope.dispatchEvent?.(
    new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, {
      detail: { section: CODEVALANCHE_VOICE_SETTINGS_DIALOG_SECTION },
    }),
  )

  const scheduler = scope.setTimeout
  const documentRef = scope.document
  if (typeof scheduler !== "function" || !documentRef) return

  let attempt = 0
  const scrollToSection = () => {
    attempt += 1
    const anchor = documentRef.getElementById(CODEVALANCHE_VOICE_SETTINGS_SECTION_ID)
    if (anchor) {
      anchor.scrollIntoView({ behavior: "smooth", block: "start" })
      return
    }
    if (attempt < 10) scheduler(scrollToSection, 60)
  }
  scheduler(scrollToSection, 60)
}
