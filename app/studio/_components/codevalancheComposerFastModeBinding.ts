import type { Dispatch, SetStateAction } from "react"
import {
  buildCodevalancheComposerFastModeParameter,
  resolveCodevalancheComposerFastModeAvailability,
  type CodevalancheComposerNativeParameter,
  type CodevalancheComposerFastModeAvailability,
} from "../../../lib/ai/codevalancheComposerFastModeCapability.ts"
import { findCodevalancheHarness } from "../../../lib/ai/codevalancheHarnessRegistry.ts"
import { hasCodevalancheHarnessNativeParameterWriter } from "../../../lib/ai/codevalancheHarnessRuntimeAdapters.ts"

/**
 * Turn the composer's currently selected model into the four-part binding the
 * Fast-mode resolver needs, without the chat panel having to know how any of
 * those four parts are spelled.
 *
 * `modelChoice` is the only source consulted, because it is the ONLY structure
 * that names all four at once and that the server re-ratifies before a run.
 * Reading the account from one place and the harness from another is how a
 * toggle survives a switch that should have invalidated it.
 */

/** The shape the composer already has for the selected model. */
export type CodevalancheComposerFastModeModelInput = {
  readonly id?: string | null
  readonly provider?: string | null
  readonly source?: string | null
  readonly nativeFastMode?: CodevalancheComposerFastModeAvailabilityInput
  readonly modelChoice?: {
    readonly connectionId?: string | null
    readonly driverId?: string | null
    readonly modelId?: string | null
    readonly harnessId?: string | null
  } | null
} | null | undefined

type CodevalancheComposerFastModeAvailabilityInput = Parameters<
  typeof resolveCodevalancheComposerFastModeAvailability
>[0]["nativeFastMode"]

/**
 * Resolve Fast availability for the selected model.
 *
 * `harnessVerified` is deliberately strict on TWO counts. The harness id must
 * resolve to a real registry row — an id nobody declares cannot have been
 * asked about a capability — and the capability must have arrived through
 * live discovery. A `static-snapshot` descriptor is a pinned catalog standing
 * in for a harness that was never reached this session; treating it as
 * verified would let a stale pin turn on a native parameter the installed
 * harness may no longer accept.
 */
export function resolveCodevalancheComposerFastModeForModel(
  model: CodevalancheComposerFastModeModelInput,
  runtime: {
    readonly hasNativeParameterWriter: (harnessId: string | null | undefined) => boolean
  } = { hasNativeParameterWriter: hasCodevalancheHarnessNativeParameterWriter },
): CodevalancheComposerFastModeAvailability {
  const choice = model?.modelChoice ?? null
  const harnessId = choice?.harnessId ?? null
  const harnessVerified = Boolean(harnessId)
    && findCodevalancheHarness(harnessId as string) !== null
    && model?.source === "live-discovery"
  // The bundled Codex protocol supports a per-turn tier; API spelling or
  // arbitrary metadata fields cannot make its Fast button actionable.
  const nativeFastMode = harnessId === "codex" && model?.nativeFastMode?.parameterName !== "serviceTierForTurn"
    ? undefined
    : model?.nativeFastMode
  return resolveCodevalancheComposerFastModeAvailability({
    providerId: choice?.driverId ?? model?.provider ?? null,
    accountRef: choice?.connectionId ?? null,
    modelId: choice?.modelId ?? model?.id ?? null,
    harnessId,
    nativeFastMode,
    nativeParameterWriter: runtime.hasNativeParameterWriter(harnessId),
    harnessVerified,
  })
}

/** The speed a person chose, for the one binding they chose it on. */
export type CodevalancheComposerSpeedSelection = {
  readonly bindingKey: string
  readonly value: string
}

export type CodevalancheComposerSpeedSelectionSetter = Dispatch<SetStateAction<CodevalancheComposerSpeedSelection | null>>

/** The chosen speed while this binding still declares it; null is the standard speed. */
export function resolveCodevalancheComposerSpeedValue(
  availability: CodevalancheComposerFastModeAvailability,
  selection: CodevalancheComposerSpeedSelection | null,
): string | null {
  if (!selection || !availability.available || availability.bindingKey !== selection.bindingKey) return null
  return buildCodevalancheComposerFastModeParameter({ availability, value: selection.value })?.value ?? null
}

export type CodevalancheComposerFastModeSubmission = {
  readonly bindingKey: string
  readonly parameter: CodevalancheComposerNativeParameter
}

/**
 * Re-ratify the panel's Fast selection against the model used by this submit.
 * A render-time toggle is never authority after a model/account/runtime switch.
 */
export function resolveCodevalancheComposerFastModeSubmissionForModel(
  model: CodevalancheComposerFastModeModelInput,
  submission: CodevalancheComposerFastModeSubmission | null | undefined,
  runtime?: Parameters<typeof resolveCodevalancheComposerFastModeForModel>[1],
): CodevalancheComposerNativeParameter | null {
  if (!submission) return null
  const availability = resolveCodevalancheComposerFastModeForModel(model, runtime)
  if (!availability.available || availability.bindingKey !== submission.bindingKey) return null
  const expected = buildCodevalancheComposerFastModeParameter({ availability, value: submission.parameter.value })
  return expected
    && expected.name === submission.parameter.name
    && expected.value === submission.parameter.value
    ? expected
    : null
}

export type CodevalancheQueuedFastModeIntentResolution =
  | { readonly kind: "none"; readonly parameter: null }
  | { readonly kind: "valid"; readonly parameter: CodevalancheComposerNativeParameter }
  | { readonly kind: "stale"; readonly parameter: null }

/** Re-ratify a durable queue row after restart and immediately before claim. */
export function resolveCodevalancheQueuedFastModeIntentForModel(
  model: CodevalancheComposerFastModeModelInput,
  intent: {
    readonly nativeParameterBindingKey?: unknown
    readonly nativeParameter?: unknown
  },
  runtime?: Parameters<typeof resolveCodevalancheComposerFastModeForModel>[1],
): CodevalancheQueuedFastModeIntentResolution {
  const hasBindingKey = intent.nativeParameterBindingKey !== undefined
  const hasParameter = intent.nativeParameter !== undefined
  if (!hasBindingKey && !hasParameter) return { kind: "none", parameter: null }
  const parameter = intent.nativeParameter
  if (
    typeof intent.nativeParameterBindingKey !== "string"
    || !parameter
    || typeof parameter !== "object"
    || Array.isArray(parameter)
  ) return { kind: "stale", parameter: null }
  const candidate = parameter as Record<string, unknown>
  if (typeof candidate.name !== "string" || typeof candidate.value !== "string") {
    return { kind: "stale", parameter: null }
  }
  const resolved = resolveCodevalancheComposerFastModeSubmissionForModel(model, {
    bindingKey: intent.nativeParameterBindingKey,
    parameter: { name: candidate.name, value: candidate.value },
  }, runtime)
  return resolved
    ? { kind: "valid", parameter: resolved }
    : { kind: "stale", parameter: null }
}
