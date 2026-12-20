import { resolveCodevalancheProviderCapability } from "../codevalancheProviderCapabilityRegistry.ts"
import type { CodevalancheProviderCapabilityDecision } from "../codevalancheProviderCapabilityKernel.ts"
import {
  resolveTextModelProviderId,
  stripProviderPrefix,
  type SupportedAiProvider,
} from "../textModelProviderIds.ts"

export type TextModelCapabilityProfile = {
  provider: SupportedAiProvider
  modelId: string
  nativeStructuredOutput: boolean
  /**
   * Large union schemas (the agent-loop write contract) compile only on
   * providers whose structured-output engine accepts them. Gemini rejects
   * them with HTTP 400 "too many states for serving" and must stay on JSON
   * mode with post-hoc validation for those requests.
   */
  nativeStructuredOutputLargeSchema: boolean
  nativeTokenCounting: boolean
  nativeMultipartInput: boolean
  nativeToolCalling: boolean
  /** Full-file write payloads ship as contentLines[] instead of one content string. */
  lineBasedFilePayload: boolean
  reasoningControl: "none" | "openai_reasoning_effort" | "zai_reasoning_effort" | "gemini_thinking_budget" | "gemini_thinking_level"
}

export function resolveTextModelCapabilityProfile(modelId: string): TextModelCapabilityProfile {
  const provider = resolveTextModelProviderId(modelId)
  const normalized = stripProviderPrefix(modelId).trim().toLowerCase()

  return {
    provider,
    modelId,
    nativeStructuredOutput: declares(provider, "native_structured_output"),
    nativeStructuredOutputLargeSchema: declares(provider, "native_structured_output_large_schema"),
    nativeTokenCounting: declares(provider, "native_token_counting"),
    nativeMultipartInput: supportsNativeMultipartInput(provider, normalized),
    nativeToolCalling: declares(provider, "native_tool_calling"),
    // Note the polarity. The kernel term names the ability to ship a whole file
    // as ONE escaped JSON string, which only a schema-constrained decoder has,
    // so the line-array payload is what an undeclared — or unmigrated, or
    // unknown — family keeps receiving. Spelling the term the other way round
    // would have moved every silent family onto the riskier shape.
    lineBasedFilePayload: !declares(provider, "single_string_file_payload"),
    reasoningControl: resolveReasoningControl(provider, normalized),
  }
}

/**
 * The module-local boolean view of a kernel decision.
 *
 * `codevalancheProviderCapabilityRegistry.ts` deliberately ships no boolean
 * convenience form, and its note says why: a bare `true` that cannot say
 * whether it came from a migrated SPI or from an unmigrated catalog row is a
 * false receipt waiting to be written. That note also states the sanctioned
 * shape — "callers that only branch read `.status === granted` themselves" —
 * which is what this is: not exported, used only to fill a profile whose fields
 * are booleans by contract, and sitting beside
 * `resolveTextModelVisionCapabilityDecision`, which remains the exported door
 * for any caller that needs the provenance rather than the branch.
 *
 * Fail-closed by construction: an unknown provider, an unknown capability, a
 * declaration source that throws, and a known family that did not declare all
 * produce a status other than `"granted"`, and every one of them lands here as
 * `false`. There is no arm that turns a denial back into a yes.
 */
function declares(provider: SupportedAiProvider, capabilityId: string): boolean {
  return resolveCodevalancheProviderCapability(provider, capabilityId).status === "granted"
}

/**
 * THE product's vision/multipart question, answered by the capability kernel.
 *
 * Every `SupportedAiProvider` spelling is also a registered
 * `CodevalancheProviderDriverId`, so the raw id is handed to the kernel and the
 * kernel's own door normalizer resolves it. The decision — not a bare boolean —
 * is what this function returns, because the provenance (`provider-spi` vs
 * `legacy-catalog`) is the only thing that distinguishes a family that has
 * declared the capability from one still answered by an unmigrated catalog row,
 * and the owner decision requires that distinction to survive to the call site.
 *
 * Fail-closed by construction: the kernel denies an unknown capability, an
 * unregistered driver, a source that throws, and a registered family that did
 * not declare `vision`. There is no arm here that turns a denial back into a
 * yes.
 */
export function resolveTextModelVisionCapabilityDecision(
  modelId: string,
): CodevalancheProviderCapabilityDecision {
  return resolveCodevalancheProviderCapability(resolveTextModelProviderId(modelId), "vision")
}

/**
 * Model-level NARROWING on top of the family declaration.
 *
 * A kernel declaration is per-family, but some model families inside a
 * vision-declaring provider have no image endpoint at all (embedding models,
 * the legacy OpenAI completion grammars). This list may only ever REMOVE the
 * capability from a model whose family declared it — it can never add one, so
 * the declaration stays the ceiling and this stays fail-closed.
 */
function isNonMultipartModelWithinFamily(
  provider: SupportedAiProvider,
  normalizedModelId: string,
): boolean {
  if (normalizedModelId.includes("embedding")) return true
  if (provider === "openai") {
    return normalizedModelId.startsWith("gpt-3.5") || normalizedModelId.startsWith("text-")
  }
  return false
}

function supportsNativeMultipartInput(provider: SupportedAiProvider, normalizedModelId: string) {
  // The family-level answer is the kernel's declaration, never a provider-id
  // conditional maintained here. A family that has not declared `vision` is
  // refused; it is not assumed.
  if (resolveCodevalancheProviderCapability(provider, "vision").status !== "granted") return false
  return !isNonMultipartModelWithinFamily(provider, normalizedModelId)
}

/**
 * Which reasoning MECHANISM a model takes — sourced from the kernel, not from a
 * hand-maintained provider ladder.
 *
 * The generic `reasoning_effort` capability cannot answer this: it is declared
 * by openai, anthropic-cli, zai, codex and zai-plan, and those
 * families take four different request shapes (and `anthropic-cli` takes a CLI
 * flag the profile has no arm for at all). So the kernel carries one term per
 * MECHANISM and this function reads them in a fixed order.
 *
 * The gemini-3 arm is a model-level SELECTION among mechanisms the family
 * already declared — the same layering as `isNonMultipartModelWithinFamily`. It
 * can only ever choose between declared options, never introduce one: if the
 * Gemini SPI stopped declaring `reasoning_thinking_level`, a gemini-3 model
 * would fall to the budget arm rather than keep a control the family disowned.
 *
 * KNOWN GAP, recorded rather than hidden: `zai-plan` answered
 * `zai_reasoning_effort` before this routing and answers `"none"` after it. Its
 * runtime genuinely takes the control — `buildCodevalancheZaiReasoningBody` has an
 * explicit `providerId === "zai-plan"` arm — but the family has no SPI (its
 * parser would only ever answer absent, so the migration was deliberately held)
 * and its only declaration is a legacy catalog row whose vocabulary predates
 * these terms. Reading that row's generic `reasoning_effort` as a mechanism
 * would hand `anthropic-cli` an OpenAI-or-Z.ai wire shape it does not take,
 * which is the fail-open move this whole change exists to avoid. The narrowing
 * is inert today — `reasoningControl` has no production reader outside this
 * module — and the fix is to declare the mechanism on a `zai-plan` SPI or on its
 * catalog row, both outside this lane's write-set.
 */
function resolveReasoningControl(
  provider: SupportedAiProvider,
  normalizedModelId: string,
): TextModelCapabilityProfile["reasoningControl"] {
  if (
    declares(provider, "reasoning_thinking_level")
    && /^gemini-3(?:\.|-)/.test(normalizedModelId)
  ) {
    return "gemini_thinking_level"
  }
  if (declares(provider, "reasoning_thinking_budget")) return "gemini_thinking_budget"
  if (declares(provider, "reasoning_effort_openai")) return "openai_reasoning_effort"
  if (declares(provider, "reasoning_effort_zai")) return "zai_reasoning_effort"
  return "none"
}
