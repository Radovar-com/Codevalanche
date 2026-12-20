/**
 * What the walk shows, and — more importantly — what it refuses to show.
 *
 * TWO LAYERS, and the split is the design:
 *
 *   SLIDES  — six, each one thing a new user has to decide or do to get a
 *             first answer out of Codevalanche: what it is, where models run,
 *             whether that works, which folder, what it may do, and a first
 *             task. Every slide can be skipped; the checklist keeps what was
 *             left undone.
 *   CHECKS  — six. The full inventory of what a set-up Codevalanche looks like.
 *             The slides carry the ones they configure; every one of them also
 *             lives in the persistent checklist and the Setup Guide.
 *
 * THIS IS THE THIRD SHAPE OF THE WALK. The first shipped nine slides — a funnel
 * with eight places to leave. The second cut it to three and pushed the
 * project, the first task and the phone into a checklist; measured against a
 * person who has never used an AI coding tool, that left them at "Start
 * building" with no folder, no verified model and no idea what to type. Six is
 * the number of decisions, not a compromise between three and nine, and each
 * slide says what it needs in one line.
 *
 * WHY THE COPY IS NOT HERE. The words a user reads live in the localization
 * bundles (`studio.onboarding.*`), keyed from the slide id, so every language
 * gets the same slide and the scanner can hold the .tsx honest. The English
 * `title` kept on each slide is the developer-facing name the rail and the
 * screen-reader fallback use; it is never the headline on the card.
 */

// ---------------------------------------------------------------------------
// Checks — the six things a set-up Codevalanche has
//
// #99 (owner, 11 Oct 2026): the "permissions" check (Ask / Plan / Full access)
// is gone. The level lives in the composer's picker, and with nothing picked
// the harness's own setting applies (#54).
// ---------------------------------------------------------------------------

/**
 * Unchanged vocabulary. The checks, the checklist, the Setup Guide, the
 * evidence bundle and the summary are all keyed by these, and they outlived two
 * slide rewrites precisely because they describe the MACHINE rather than the
 * flow. A slide count is a product decision; "is Claude Code signed in" is not.
 */
export const CODEVALANCHE_ONBOARDING_STEP_IDS = [
  "privacy",
  "providers",
  "local_ai",
  "project",
  "first_task",
  "companion",
] as const

export type CodevalancheOnboardingStepId = (typeof CODEVALANCHE_ONBOARDING_STEP_IDS)[number]

/**
 * Whether the thing behind a check can be absent on a given machine.
 *
 * `may_be_unavailable` means the integration can genuinely be missing — and
 * when it is, the row says so plainly rather than simulating the feature.
 * Pairing is the only one: the mobile bridge is a host capability, and a build
 * without it must not draw a QR code that pairs nothing.
 */
type CodevalancheOnboardingStepAvailability = "always_present" | "may_be_unavailable"

export type CodevalancheOnboardingStep = {
  readonly id: CodevalancheOnboardingStepId
  readonly title: string
  /** One line. What this is, in the user's terms. */
  readonly summary: string
  /** What it configures. */
  readonly purpose: string
  /** Why Codevalanche asks. Never "because setup requires it". */
  readonly why: string
  /** Which data it touches, and where that data goes. */
  readonly dataUse: string
  /** What the user will see that proves it worked. */
  readonly successCriterion: string
  readonly availability: CodevalancheOnboardingStepAvailability
  /**
   * True when getting a first answer out of Codevalanche is impossible without it.
   */
  readonly blocksFirstValue: boolean
}

export const CODEVALANCHE_ONBOARDING_STEPS: readonly CodevalancheOnboardingStep[] = [
  {
    id: "privacy",
    title: "What stays on this computer",
    summary: "Your code, your sign-ins, and the one thing that leaves.",
    purpose:
      "Show, before you connect anything, which parts of Codevalanche are local-only and which parts talk to a provider you choose.",
    why:
      "A coding agent reads your source. You are entitled to know what leaves the machine before you point one at a folder, not after.",
    dataUse:
      "Your projects, conversations, settings and local models live in Codevalanche's user-data folder on this computer. Sign-ins are held by Claude Code or Codex themselves and API keys by the system keychain — Codevalanche never stores or copies them. When you run a task on a cloud model, the prompt and the files that task reads are sent to that provider under your own account.",
    successCriterion:
      "You can name, without guessing, which of your data would leave this computer if you ran a task right now.",
    availability: "always_present",
    blocksFirstValue: true,
  },
  {
    id: "providers",
    title: "Claude or ChatGPT sign-in",
    summary: "Checked live on this machine, with the versions Codevalanche found.",
    purpose:
      "Point Codevalanche at Claude Code or Codex on this computer, and open the sign-in for whichever one you want to use.",
    why:
      "Codevalanche drives Claude Code and Codex as programs on this computer under your own account and subscription. It ships no API keys of its own, so until one of them answers, no cloud task can run.",
    dataUse:
      "Codevalanche reads each tool's installed version and whether its own sign-in reports a valid session. It never reads, copies or transmits the sign-in itself; signing in happens in the tool's own flow.",
    successCriterion:
      "A row reports a signed-in session that Codevalanche observed just now, with the version it found.",
    availability: "always_present",
    blocksFirstValue: true,
  },
  {
    id: "local_ai",
    title: "A model that runs here",
    summary: "No account, no subscription, no network — if this machine can hold it.",
    purpose:
      "Check what this computer can run locally, and start the download if you want a model that works with no account at all.",
    why:
      "A local model is the only path that needs no provider and no network. Codevalanche measures this machine before it offers one, so you are not handed a download that cannot run when it lands.",
    dataUse:
      "Codevalanche reads this machine's memory, CPU count, GPU and free disk space to size the offer. Those measurements stay on this computer. A download, if you start one, fetches model files from the catalog's published source into Codevalanche's model store.",
    successCriterion:
      "The step names a specific model, its size, the free space it needs, and either an installed model or a download you started.",
    availability: "always_present",
    blocksFirstValue: true,
  },
  {
    id: "project",
    title: "A project folder",
    summary: "The exact folder an agent may read and change.",
    purpose:
      "Open the folder Codevalanche works in, which becomes the boundary for every run against it.",
    why:
      "Every run is scoped to a project folder. An agent reads nothing outside it and writes nothing outside it.",
    dataUse:
      "Codevalanche records the folder path in its project list on this computer and reads files inside it when a task runs. Nothing outside the folder is read as project context.",
    successCriterion:
      "Codevalanche names the exact folder path it opened, and it is the folder you chose.",
    availability: "always_present",
    blocksFirstValue: false,
  },
  {
    id: "first_task",
    title: "One reviewed change",
    summary: "The approval card, met on something real.",
    purpose:
      "Run a task and decide on the change it proposes, so the approval card is something you have used rather than something you were shown.",
    why:
      "The approval card is the moment that decides whether Codevalanche is trustworthy on this machine. Meeting it inside a tour teaches nothing; meeting it on your own work teaches everything.",
    dataUse:
      "The task reads files in your project folder and sends them, with your prompt, to the model you connected. No file is written until you approve the change the preview shows.",
    successCriterion:
      "You have accepted or rejected at least one proposed change, and nothing in your folder changed until you chose.",
    availability: "always_present",
    blocksFirstValue: false,
  },
  {
    id: "companion",
    title: "Your phone",
    summary: "Optional. Watch runs and approve changes away from the keyboard.",
    purpose:
      "Pair the Codevalanche companion app with this desktop over your local network.",
    why:
      "Runs take minutes. Approving from a phone is the difference between a run that waits for you and a run that finishes. Nothing else depends on it.",
    dataUse:
      "Pairing shows a one-time code and this computer's local-network address. The phone talks to this desktop directly over your network; no Codevalanche server is involved and no account is created.",
    successCriterion:
      "Either a paired device appears in the list, or Codevalanche states plainly that pairing is unavailable on this build and why.",
    availability: "may_be_unavailable",
    blocksFirstValue: false,
  },
]

const CODEVALANCHE_ONBOARDING_STEPS_BY_ID: ReadonlyMap<CodevalancheOnboardingStepId, CodevalancheOnboardingStep> =
  new Map(CODEVALANCHE_ONBOARDING_STEPS.map((step) => [step.id, step]))

export function getCodevalancheOnboardingStep(id: CodevalancheOnboardingStepId): CodevalancheOnboardingStep {
  const step = CODEVALANCHE_ONBOARDING_STEPS_BY_ID.get(id)
  if (!step) throw new Error(`Unknown Codevalanche onboarding step: ${String(id)}`)
  return step
}

/** Every check. The checklist and the Setup Guide show all of them. */
export const CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS: readonly CodevalancheOnboardingStepId[] =
  CODEVALANCHE_ONBOARDING_STEP_IDS

// ---------------------------------------------------------------------------
// Slides — the six decisions
// ---------------------------------------------------------------------------

export const CODEVALANCHE_ONBOARDING_SLIDE_IDS = [
  "welcome",
  "appearance",
  "models",
  "project",
  "import",
  "task",
] as const

export type CodevalancheOnboardingSlideId = (typeof CODEVALANCHE_ONBOARDING_SLIDE_IDS)[number]

export type CodevalancheOnboardingSlide = {
  readonly id: CodevalancheOnboardingSlideId
  /** 1-based place in the walk. */
  readonly ordinal: number
  /** Developer-facing name. The rail and the screen-reader fallback use it. */
  readonly title: string
  /** Localization key of the one-word rail label. */
  readonly railKey: `studio.onboarding.${CodevalancheOnboardingSlideId}.rail`
  /** Localization key of the card headline. */
  readonly titleKey: `studio.onboarding.${CodevalancheOnboardingSlideId}.title`
  /** Which checks this slide carries. May be empty: `import` reads its own sources. */
  readonly checkIds: readonly CodevalancheOnboardingStepId[]
  /**
   * Every slide can be skipped. This is not a formality: a person who wants to
   * look around before deciding anything must be able to, and the checklist
   * keeps whatever was left. A step that cannot be skipped is a step that
   * holds the product hostage to its own setup.
   */
  readonly skippable: true
}

function slide(
  id: CodevalancheOnboardingSlideId,
  ordinal: number,
  title: string,
  checkIds: readonly CodevalancheOnboardingStepId[],
): CodevalancheOnboardingSlide {
  return {
    id,
    ordinal,
    title,
    railKey: `studio.onboarding.${id}.rail`,
    titleKey: `studio.onboarding.${id}.title`,
    checkIds,
    skippable: true,
  }
}

/**
 * THE walk. Five slides, each a decision (owner, 2026-09-06: "extremely
 * simple"; the live check moved onto the models slide, the permissions slide
 * left the walk — its three toggles live in Settings and the composer's
 * shield control is the level — and importing conversations joined it):
 *
 *   1. what Codevalanche does, in one sentence, and what leaves this computer;
 *   1b. how it looks: light, dark or the system's, and the accent (Maintainer,
 *      10 Dec 2026: "Make it yours", the step he liked in another app's first
 *      run). It writes the appearance settings the Settings page writes;
 *   2. which AI — a Claude or ChatGPT sign-in found on this computer, an API
 *      key, or a free model downloaded here — with the live check inline: the
 *      tick appears only when the chosen tool answered;
 *   3. which folder an agent may read and change, or a sample project;
 *   4. conversations from Claude Code, Codex or Cursor already on this
 *      computer, imported so they continue here (optional);
 *   5. a first task that is safe to run.
 */
export const CODEVALANCHE_ONBOARDING_SLIDES: readonly CodevalancheOnboardingSlide[] = [
  slide("welcome", 1, "Welcome", ["privacy"]),
  // The look is a preference, not a check: nothing about a first answer
  // depends on it, and the appearance settings already remember it.
  slide("appearance", 2, "Appearance", []),
  slide("models", 3, "Models", ["providers", "local_ai"]),
  slide("project", 4, "Project", ["project"]),
  // Import reads the import sources live rather than carrying a persisted
  // check: nothing about a first answer depends on it.
  slide("import", 5, "Import", []),
  slide("task", 6, "First task", ["first_task"]),
]

const CODEVALANCHE_ONBOARDING_SLIDES_BY_ID: ReadonlyMap<CodevalancheOnboardingSlideId, CodevalancheOnboardingSlide> =
  new Map(CODEVALANCHE_ONBOARDING_SLIDES.map((entry) => [entry.id, entry]))

export function getCodevalancheOnboardingSlide(id: CodevalancheOnboardingSlideId): CodevalancheOnboardingSlide {
  const entry = CODEVALANCHE_ONBOARDING_SLIDES_BY_ID.get(id)
  if (!entry) throw new Error(`Unknown Codevalanche onboarding slide: ${String(id)}`)
  return entry
}

export function isCodevalancheOnboardingSlideId(value: unknown): value is CodevalancheOnboardingSlideId {
  return typeof value === "string"
    && (CODEVALANCHE_ONBOARDING_SLIDE_IDS as readonly string[]).includes(value)
}

export function canSkipCodevalancheOnboardingSlide(id: CodevalancheOnboardingSlideId): boolean {
  return getCodevalancheOnboardingSlide(id).skippable
}

/**
 * The checks no slide carries — the ones the product asks for in its own time.
 *
 * Named as a derivation rather than a second list, so a check that gains a
 * slide leaves this set automatically and cannot end up in both places.
 */
export function listCodevalancheOnboardingDeferredCheckIds(): readonly CodevalancheOnboardingStepId[] {
  const onSlides = new Set(CODEVALANCHE_ONBOARDING_SLIDES.flatMap((entry) => entry.checkIds))
  return CODEVALANCHE_ONBOARDING_STEP_IDS.filter((id) => !onSlides.has(id))
}

/**
 * Which slide carries a given check, if any.
 *
 * `null` for a deferred check. That `null` is meaningful rather than missing:
 * a check no slide carries can never be "skipped", because the user was never
 * asked. It is simply not done yet, which is what the checklist says.
 */
export function resolveCodevalancheOnboardingSlideForCheck(
  checkId: CodevalancheOnboardingStepId,
): CodevalancheOnboardingSlideId | null {
  return CODEVALANCHE_ONBOARDING_SLIDES
    .find((entry) => entry.checkIds.includes(checkId))?.id ?? null
}
