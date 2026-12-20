/**
 * The per-model minimum CLI version gate.
 *
 * WHAT IT SOLVES. A harness chip in the picker says "Installed 0.9.0". It does
 * NOT say whether THAT version can run the model beside it. Until this module,
 * a user on an old CLI could pick a model, send, and meet the failure a turn
 * later — the exact shape a picker exists to prevent. The gate explains it
 * BEFORE the run, on the chip that offers the combination.
 *
 * THE GOVERNING LAW, copied deliberately from
 * `codevalancheDesktopCliVersionPolicy.ts`: **Codevalanche may only assert a
 * minimum when a real authority for it exists in this repository.** Inventing a
 * threshold lies in the most damaging direction — telling a user to upgrade a
 * perfectly working CLI. So:
 *
 *   - every declared minimum carries an `authority` string naming the upstream
 *     change that established it. The type REQUIRES it, so a future entry
 *     cannot be added without one;
 *   - a harness or model with no declared minimum answers `not_asserted`, and
 *     the picker says nothing extra about it;
 *   - a detected version this build cannot parse answers `version_unreadable`,
 *     never `unsatisfied`. "I could not read your version" is not "your version
 *     is too old".
 *
 * TWO LEVELS, because they are different facts. A HARNESS floor is what the
 * adapter itself needs to work at all (the Gemini CLI adapter's only transport
 * is `--output-format stream-json`, so a CLI without that flag cannot run any
 * model). A MODEL minimum is what one specific model needs on top of that.
 * The stricter of the two applies, and the answer names which one it came from.
 *
 * PURE module: no `node:` imports. The picker is a client component and reads
 * this directly.
 */

import type { CodevalancheHarnessId } from "./codevalancheHarnessRegistry.ts"

export type CodevalancheHarnessMinimumCliVersionRequirement = {
  /** Inclusive floor, `major.minor.patch`. */
  readonly minimumVersion: string
  /**
   * WHY this floor exists — the upstream change that established it. Required
   * by the type so an undocumented threshold cannot be declared.
   */
  readonly authority: string
}

export type CodevalancheHarnessMinimumCliVersionDeclaration = {
  /** Applies to every model this harness executes. */
  readonly harnessFloor?: CodevalancheHarnessMinimumCliVersionRequirement
  /** Keyed by the QUALIFIED Codevalanche model id, e.g. `gemini:gemini-3.1-pro`. */
  readonly perModel?: Readonly<Record<string, CodevalancheHarnessMinimumCliVersionRequirement>>
}

/**
 * The declarations. Deliberately small: only entries whose authority was read
 * from upstream belong here.
 *
 * `claude-code`, `codex` and `deepseek-harness` are ABSENT rather than empty
 * because no verified per-model floor has been established for them; the CLI's
 * own compatibility verdict already covers "this build is too old to run at
 * all", and duplicating a guess here would be a second, weaker authority.
 */
export const CODEVALANCHE_HARNESS_MODEL_MINIMUM_CLI_VERSIONS: Readonly<Partial<Record<
  CodevalancheHarnessId,
  CodevalancheHarnessMinimumCliVersionDeclaration
>>> = {
  "gemini-cli": {
    harnessFloor: {
      minimumVersion: "0.10.0",
      authority:
        "Codevalanche's Gemini CLI adapter reads only `--output-format stream-json`."
        + " Upstream added that flag in google-gemini/gemini-cli commit 47f69317"
        + " (\"Add support for output-format stream-json flag for headless mode\", #10883,"
        + " 2025-10-15), first shipped in @google/gemini-cli 0.10.0 (2025-10-22)."
        + " An older CLI prints prose the adapter cannot read at all.",
    },
  },
}

export type CodevalancheHarnessMinimumCliVersionVerdict =
  /** No authority exists for this harness/model pair. Say nothing. */
  | { readonly kind: "not_asserted" }
  /** An authority exists but no version could be read to judge against it. */
  | {
    readonly kind: "version_unreadable"
    readonly requirement: CodevalancheHarnessMinimumCliVersionRequirement
    readonly scope: "harness" | "model"
    readonly detectedVersion: string | null
  }
  | {
    readonly kind: "satisfied"
    readonly requirement: CodevalancheHarnessMinimumCliVersionRequirement
    readonly scope: "harness" | "model"
    readonly detectedVersion: string
  }
  | {
    readonly kind: "unsatisfied"
    readonly requirement: CodevalancheHarnessMinimumCliVersionRequirement
    readonly scope: "harness" | "model"
    readonly detectedVersion: string
  }

/**
 * `1.2.3`, `v1.2.3`, `1.2.3-nightly.4`, `1.2.3 (build 9)` → `[1, 2, 3]`.
 * Anything else → null, which becomes `version_unreadable`, never a comparison
 * against a guessed number.
 */
export function parseCodevalancheCliVersionTriple(
  value: string | null | undefined,
): readonly [number, number, number] | null {
  if (typeof value !== "string") return null
  const match = value.trim().match(/^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?![\d.])/u)
  if (!match) return null
  const parts = [match[1], match[2], match[3]].map((part) => Number.parseInt(part ?? "", 10))
  if (parts.some((part) => !Number.isSafeInteger(part) || part < 0)) return null
  return [parts[0]!, parts[1]!, parts[2]!]
}

/** -1 / 0 / 1, or null when either side is unreadable. */
export function compareCodevalancheCliVersions(left: string, right: string): number | null {
  const a = parseCodevalancheCliVersionTriple(left)
  const b = parseCodevalancheCliVersionTriple(right)
  if (!a || !b) return null
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! < b[index]! ? -1 : 1
  }
  return 0
}

/**
 * The stricter of the model's own minimum and the harness floor, or null when
 * neither is declared. Returning the STRICTER (not the model's, not the
 * floor's) is what stops a per-model entry from silently lowering a floor the
 * adapter genuinely needs.
 */
export function resolveCodevalancheHarnessMinimumCliVersionRequirement(input: {
  readonly harnessId: string | null | undefined
  readonly modelId: string | null | undefined
  readonly declarations?: typeof CODEVALANCHE_HARNESS_MODEL_MINIMUM_CLI_VERSIONS
}): { readonly requirement: CodevalancheHarnessMinimumCliVersionRequirement; readonly scope: "harness" | "model" } | null {
  if (!input.harnessId) return null
  const table = input.declarations ?? CODEVALANCHE_HARNESS_MODEL_MINIMUM_CLI_VERSIONS
  const declaration = table[input.harnessId as CodevalancheHarnessId]
  if (!declaration) return null
  const floor = declaration.harnessFloor ?? null
  const model = input.modelId ? declaration.perModel?.[input.modelId] ?? null : null
  if (floor && model) {
    const comparison = compareCodevalancheCliVersions(model.minimumVersion, floor.minimumVersion)
    // An unreadable declared version is a repository bug, not a user problem:
    // fall back to the floor, which is the requirement the adapter cannot do
    // without, rather than to the entry we could not read.
    if (comparison === null || comparison <= 0) return { requirement: floor, scope: "harness" }
    return { requirement: model, scope: "model" }
  }
  if (model) return { requirement: model, scope: "model" }
  if (floor) return { requirement: floor, scope: "harness" }
  return null
}

export function projectCodevalancheHarnessMinimumCliVersion(input: {
  readonly harnessId: string | null | undefined
  readonly modelId: string | null | undefined
  readonly detectedVersion: string | null | undefined
  readonly declarations?: typeof CODEVALANCHE_HARNESS_MODEL_MINIMUM_CLI_VERSIONS
}): CodevalancheHarnessMinimumCliVersionVerdict {
  const resolved = resolveCodevalancheHarnessMinimumCliVersionRequirement(input)
  if (!resolved) return { kind: "not_asserted" }
  const detectedVersion = typeof input.detectedVersion === "string" && input.detectedVersion.trim()
    ? input.detectedVersion.trim()
    : null
  const comparison = detectedVersion
    ? compareCodevalancheCliVersions(detectedVersion, resolved.requirement.minimumVersion)
    : null
  if (comparison === null) {
    return {
      kind: "version_unreadable",
      requirement: resolved.requirement,
      scope: resolved.scope,
      detectedVersion,
    }
  }
  return {
    kind: comparison < 0 ? "unsatisfied" : "satisfied",
    requirement: resolved.requirement,
    scope: resolved.scope,
    detectedVersion: detectedVersion!,
  }
}

/**
 * NO SENTENCE IS BUILT HERE. This module used to compose the picker's tooltip
 * in English, which put user-facing copy in a `.ts` file the localization
 * scanner does not read and left it with no Romanian at all. The wording now
 * lives in the Studio bundles (`studio.core.harnessUpdateNeededTitle`,
 * `studio.core.harnessVersionUnreadableTitle`) and is assembled from THIS
 * verdict by `describeCodevalancheStudioHarnessAvailability`. Only the judgment
 * is here; only the language is there.
 */
