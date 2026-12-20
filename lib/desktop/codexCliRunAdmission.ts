import { formatCodevalancheAgentExecutionRefusal as connectionExecutionMessage } from "../agent/codevalancheAgentErrorPresentation.ts"
import path from "node:path"
import type { CodevalancheAgentProviderRequest } from "../agent/codevalancheAgentPlatformKernel.ts"
import { readCodevalancheConversationHandoffPrompt } from "./chat/codevalancheConversationHandoff.ts"
import { normalizeCodevalancheAgentExternalAgentInput, redactExternalAgentText as redactExternalAgentProviderText } from "../agent/codevalancheAgentExternalAgentRun.ts"
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { decodeCodevalancheAgentDefaultChoice } from "../ai/codevalancheAgentDefaultChoiceCodec.ts"
import { isCodevalancheHarnessDefaultModelId } from "../ai/codevalancheHarnessDefaultModel.ts"
import { isCodevalancheConnectionInstanceId } from "../ai/codevalancheConnectionIdentity.ts"
import { normalizeCodevalancheNativePermission, resolveCodevalancheNativePermissionForLaunch } from "../ai/codevalancheNativePermission.ts"
import { deriveCodevalancheProviderInstance } from "../ai/codevalancheProviderConnectionDerivation.ts"
import { resolveCodevalancheApiKeyGatewayWireModelId, resolveCodevalancheApiKeyHarnessGateway } from "../ai/codevalancheApiKeyHarnessGateways.ts"
import { isCodevalancheDesktopSecretAuthorityCurrent } from "../ai/codevalancheDesktopSecretAuthority.ts"
import { resolveCodevalancheDesktopCodexNativeExecutable } from "./codevalancheDesktopCodexNativeExecutable.ts"
import { prepareCodevalancheDesktopCodexCliTrustedRuntime, resolveCodevalancheDesktopCodexCliTrustedRuntime } from "./codevalancheDesktopCodexCliCliPin.ts"
import { CODEVALANCHE_CODEX_COMMAND_CATALOG_VERSION } from "./codevalancheDesktopHarnessCommandCatalog.ts"
import { isCodexNativeCompactCommand } from "./codexCliNativeCompaction.ts"
import { resolveCodevalancheLocalRuntimeModel } from "./codevalancheDesktopLocalRuntimeModelResolution.ts"
import { resolveCodexAskForApprovalSettings } from "./codexCliApprovalConfig.ts"
import { buildCodexCliUserQuestionAnswerText } from "./codexCliUserQuestion.ts"
import { normalizeCodevalancheServedLocalCodexModelTag, normalizeReasoningEffort } from "./codexCliRunAdmissionPolicy.ts"
import { isRecord } from "./codexCliRunNotificationProjection.ts"
import type { CodevalancheCodexCliProviderInput } from "./codexCliProviderContracts.ts"
import { bindCodevalancheConnectionRunEnvironment, isCodevalancheConnectionRunEnvironmentCurrent } from "./codevalancheConnectionsRunCredentials.ts"

export async function resolveCodexRunAdmission(
  input: CodevalancheCodexCliProviderInput,
  request: CodevalancheAgentProviderRequest,
  runInput: ReturnType<typeof normalizeCodevalancheAgentExternalAgentInput>,
  rawInput: Record<string, unknown>,
  fail: (code: string, message: string) => { ok: false; error: { code: string; message: string } },
  onCredentialCaptured?: (captured: { env: ReturnType<typeof bindCodevalancheConnectionRunEnvironment>["env"]; lease: ReturnType<typeof bindCodevalancheConnectionRunEnvironment>["lease"]; envKey: string }) => void,
) {
    const normalizedNativePermission = rawInput.nativePermission === undefined || rawInput.nativePermission === null
      ? null
      : normalizeCodevalancheNativePermission(rawInput.nativePermission, "codex")
    const executionMode = normalizedNativePermission?.contractId === "codex"
      ? normalizedNativePermission
      : null
    if (rawInput.nativePermission !== undefined && rawInput.nativePermission !== null && !executionMode) {
      return fail("codex_cli_native_permission_invalid", "Codex CLI refused a permission selection that was not a native profile id.")
    }
    // #54 (owner, 11 Oct 2026): "Harness default" sends Codex no profile and no
    // approval settings, so the person's own config.toml applies. The selection
    // itself still binds the run's workspace observation (`executionMode`).
    const nativePermission = resolveCodevalancheNativePermissionForLaunch(executionMode)
    // Q80: the approval half of "Ask for approval", which the profile id alone
    // does not carry — and, since lot E (E4, D4-a/b), of "Approve for me" and
    // "Full access" too. See `resolveCodexAskForApprovalSettings`.
    const askForApprovalSettings = nativePermission
      ? resolveCodexAskForApprovalSettings(nativePermission.native.permissions)
      : null
    const displayPrompt = typeof rawInput.displayPrompt === "string" ? rawInput.displayPrompt : ""
    const modelPrompt = readCodevalancheConversationHandoffPrompt(request, runInput.prompt.trim() ? runInput.prompt : displayPrompt)
    // Lot E — E4 (F3): the person's answer to the question card this run asked;
    // the run owner calls again with it, and it is the next turn's whole text.
    // Checked against the card the way Claude's resume prompt is (throws).
    const questionResume = request.userQuestionResume ?? null
    const questionAnswerText = questionResume ? buildCodexCliUserQuestionAnswerText(questionResume) : null
    const rawAttachmentIds = Array.isArray(rawInput.attachmentIds) ? rawInput.attachmentIds : []
    if (!displayPrompt && rawAttachmentIds.length === 0) {
      return fail("codex_cli_prompt_required", "Codex CLI requires prompt text or a native attachment.")
    }

    const suppliedChoice = isRecord(request.policyContext?.modelChoice)
      ? request.policyContext.modelChoice
      : isRecord(rawInput.modelChoice)
        ? rawInput.modelChoice
        : null
    const choice = suppliedChoice ? Object.freeze({ ...suppliedChoice }) : null
    const credentialRoute = input.credentialRoute ?? (input.expectedDriverId === "openai" ? "openai_api_key" : "subscription")
    const isLocalRoute = credentialRoute === "local_engine" || credentialRoute === "local_server"
    // The BYOK vendor row this executor serves, resolved before anything is
    // spawned. An executor named for a driver with no gateway row is a wiring
    // mistake and refuses rather than falling through to an OpenAI route.
    const gateway = credentialRoute === "vendor_api_gateway"
      ? resolveCodevalancheApiKeyHarnessGateway(input.expectedDriverId)
      : null
    if (credentialRoute === "vendor_api_gateway" && (!gateway || gateway.harnessId !== "codex")) {
      return fail(
        "codex_cli_gateway_binding_missing",
        "This Codex executor names an API-key provider with no published OpenAI-compatible endpoint.",
      )
    }
    const selected = classifyCodevalancheModelSelection(runInput.selectedModelId || "")
    const nativeDefault = decodeCodevalancheAgentDefaultChoice(choice)
    if (!nativeDefault && isCodevalancheHarnessDefaultModelId(runInput.selectedModelId)
      && !(credentialRoute === "subscription" && input.expectedDriverId === "codex")) return fail("native_default_attestation_required", connectionExecutionMessage("native_default_attestation_required"))
    if (nativeDefault && (runInput.reasoningEffort || runInput.nativeParameter)) return fail("codex_cli_native_parameter_unavailable", connectionExecutionMessage("codex_cli_native_parameter_unavailable"))
    if (choice && "kind" in choice && choice.kind === "agent_default" && (!nativeDefault || nativeDefault.driverId !== "codex" || nativeDefault.harnessId !== "codex"
      || input.expectedDriverId !== "codex" || credentialRoute !== "subscription" || Boolean(runInput.selectedModelId))) {
      return fail("native_default_invalid_choice", connectionExecutionMessage("native_default_invalid_choice"))
    }
    if (
      !nativeDefault && (
      selected.kind !== "qualified"
      || selected.driverId !== input.expectedDriverId
      || !choice
      || typeof choice.connectionId !== "string"
      || choice.connectionId.trim().length === 0
      || choice.driverId !== selected.driverId
      || choice.modelId !== selected.modelId
      || choice.harnessId !== "codex"
      )
    ) {
      return fail(
        "codex_cli_exact_binding_required",
        "Codex CLI refused this run because its exact account, harness, and model binding is missing or stale.",
      )
    }
    if (!choice || typeof choice.connectionId !== "string") return fail("codex_cli_exact_binding_required", connectionExecutionMessage("codex_cli_exact_binding_required"))
    const needsNativeSourceReference = !nativeDefault && credentialRoute === "subscription" && isCodevalancheConnectionInstanceId(choice.connectionId)
    const sourceReference = needsNativeSourceReference && isRecord(choice.options) ? choice.options.nativeSourceRef : undefined
    if (needsNativeSourceReference && (typeof sourceReference !== "string" || !/^ns1_[a-f0-9]{64}$/u.test(sourceReference))) return fail("native_source_reference_required", connectionExecutionMessage("native_source_reference_required"))
    const nativeSourceReference = typeof sourceReference === "string" ? sourceReference : undefined
    const selectedDriverId = nativeDefault?.driverId ?? (selected.kind === "qualified" ? selected.driverId : null)
    if ((selectedDriverId === "openai") !== (credentialRoute === "openai_api_key")) {
      return fail("codex_cli_credential_route_mismatch", "The selected connection does not match this Codex authentication route.")
    }
    if ((selectedDriverId === "lmstudio" || selectedDriverId === "openai-compatible-local") !== (credentialRoute === "local_server")) {
      return fail("codex_cli_credential_route_mismatch", "The selected local server does not match this Codex endpoint route.")
    }
    if (credentialRoute === "openai_api_key" && !choice.connectionId.startsWith("cvconn_")
      && choice.connectionId !== deriveCodevalancheProviderInstance({ driverId: "openai", binding: { kind: "account", accountRef: null } }).providerInstanceId) {
      return fail("codex_cli_exact_account_required", "The selected OpenAI connection does not match the loaded API-key connection.")
    }
    // Capture the exact native publication before the first asynchronous probe.
    // A managed connection never resolves its credential from the ambient env.
    let credentialBinding: ReturnType<typeof bindCodevalancheConnectionRunEnvironment> | null = null
    if (credentialRoute === "openai_api_key" || gateway) {
      try {
        credentialBinding = bindCodevalancheConnectionRunEnvironment({ providerId: gateway?.driverId ?? "openai", connectionId: choice.connectionId, env: input.env })
        Object.freeze(credentialBinding.env)
      } catch (error) {
        const code = error instanceof Error ? error.message : "connection_binding_unavailable"
        return fail(code.startsWith("connection_") ? code : "connection_binding_unavailable", connectionExecutionMessage("connection_binding_unavailable"))
      }
    }
    const connectionCredentialEnv = credentialBinding?.env ?? null
    const connectionLease = credentialBinding?.lease ?? null
    const admittedChoice = Object.freeze({ ...choice, connectionId: connectionLease?.connectionId ?? choice.connectionId })
    if (connectionCredentialEnv) onCredentialCaptured?.({ env: connectionCredentialEnv, lease: connectionLease, envKey: gateway?.credentialEnvKey ?? "OPENAI_API_KEY" })
    const apiCredentialEnv = credentialRoute === "openai_api_key" ? connectionCredentialEnv as Record<string, string> : null
    const apiKey = apiCredentialEnv?.OPENAI_API_KEY ?? null
    const capturedKey = apiKey ?? (gateway ? connectionCredentialEnv?.[gateway.credentialEnvKey] : null)
    const redactExternalAgentText = (text: string) => redactExternalAgentProviderText(text, capturedKey ? [capturedKey] : undefined)
    if (apiCredentialEnv && !apiKey?.trim()) return fail("codex_cli_api_key_required", "The selected OpenAI API-key connection has no loaded API key.")
    if (apiCredentialEnv && !connectionLease && !isCodevalancheDesktopSecretAuthorityCurrent(apiCredentialEnv)) return fail("codevalanche_desktop_secret_authority_stale", "The selected OpenAI credential is stale or revoked.")
    if (apiCredentialEnv && !connectionLease && choice.connectionId !== deriveCodevalancheProviderInstance({ driverId: "openai", binding: { kind: "account", accountRef: null } }).providerInstanceId) {
      return fail("codex_cli_exact_account_required", "The selected OpenAI connection does not match the loaded API-key connection.")
    }
    // The loopback facade serves Codevalanche's OWN model ids only. An id from
    // another local server would name a different server than the one this
    // route reaches, so it is refused rather than translated.
    // The BYOK vendor key, under the exact spelling its row names. Missing
    // refuses here; it never falls back to the user's own OpenAI key.
    const gatewayToken = gateway ? (connectionCredentialEnv?.[gateway.credentialEnvKey] || "").trim() : ""
    if (gateway && !gatewayToken) {
      return fail(
        "codex_cli_api_key_required",
        `${gateway.vendorLabel} execution requires its own API key in the current Codevalanche runtime and never falls back to an OpenAI credential.`,
      )
    }
    const localModelTag = credentialRoute === "local_engine"
      ? normalizeCodevalancheServedLocalCodexModelTag(runInput.selectedModelId)
      : null
    if (credentialRoute === "local_engine" && !localModelTag) {
      return fail(
        "local_harness_engine_only",
        "Codex over the loopback facade executes only Codevalanche-served local models (creator-local ids), byte-for-byte.",
      )
    }
    const model = localModelTag
      ?? (selected.kind === "qualified" ? gateway ? resolveCodevalancheApiKeyGatewayWireModelId(gateway, selected.modelId) : selected.modelId : undefined)
    const effort = normalizeReasoningEffort(runInput.reasoningEffort)
    const workspaceRoot = path.resolve(runInput.workspaceRoot)
    const runtimeLocation = {
      stateRoot: input.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, resourcesPath: input.env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH,
      platform: input.platform, arch: input.arch,
    }
    // #167: a send in a process's first seconds could be its first Codex
    // resolution (~3 s of synchronous pack verification); verified off the loop first.
    if (!input.spawnImpl) await prepareCodevalancheDesktopCodexCliTrustedRuntime(runtimeLocation)
    if (connectionCredentialEnv && !isCodevalancheConnectionRunEnvironmentCurrent(connectionCredentialEnv)) return fail("connection_run_lease_stale", connectionExecutionMessage("connection_run_lease_stale"))
    const trustedRuntime = input.spawnImpl ? null : resolveCodevalancheDesktopCodexCliTrustedRuntime(runtimeLocation)
    const executablePath = trustedRuntime?.executablePath || (input.spawnImpl
      ? input.executablePath || resolveCodevalancheDesktopCodexNativeExecutable(process.cwd(), input.platform, input.arch)
      : null)
    if (!executablePath) {
      if (input.executablePath && !input.spawnImpl) return fail("native_cli_identity_mismatch", "The selected Codex executable has no trusted runtime identity.")
      return fail("codex_cli_unavailable", "The pinned official Codex CLI is not available in this build.")
    }

    const continuity = readContinuityIdentity(request)
    if (!continuity) {
      return fail("codex_cli_continuity_identity_required", "Codex CLI requires the selected workspace conversation identity.")
    }

    // local_engine resolves the loopback launch ONCE, before any evidence is
    // built: the per-run engine grant IS the credential for this route.
    let localEngineLaunch: { ok: true; baseUrl: string; token: string } | { ok: false; code: string; message: string } | null = credentialRoute === "local_engine"
      ? (input.resolveLocalEngineLaunch
        ? await input.resolveLocalEngineLaunch()
        : {
          ok: false as const,
          code: "local_engine_launch_unavailable",
          message: "This build wired no loopback launch resolver for Codex local execution.",
        })
      // A BYOK gateway needs no resolver: its endpoint is a published constant
      // and its credential is already in the sidecar environment. It reaches
      // the SAME isolated-home branch below, so the vendor's `base_url`,
      // `wire_api` and `env_key` are the only provider configuration the child
      // sees — and no `auth.json`, because a vendor API key is not an account.
      : gateway ? { ok: true as const, baseUrl: gateway.baseUrl, token: gatewayToken }
      : null
    if (localEngineLaunch && localEngineLaunch.ok === false) {
      return fail(credentialRoute === "local_server" ? localEngineLaunch.code : "local_engine_unavailable", localEngineLaunch.message)
    }

    const localModelLabel = credentialRoute === "local_engine"
      ? resolveCodevalancheLocalRuntimeModel(runInput.selectedModelId || "")?.model.label
        ?? localModelTag ?? runInput.selectedModelId ?? "this model"
      : ""
    return { ok: true as const, nativeDefault, nativeSourceReference, trustedRuntime, nativePermission, executionMode, askForApprovalSettings, displayPrompt, modelPrompt, questionResume, questionAnswerText, choice: admittedChoice, credentialRoute, isLocalRoute, gateway, selected, apiCredentialEnv, apiKey, connectionCredentialEnv, connectionLease, redactExternalAgentText, localModelTag, model, effort, workspaceRoot, executablePath, continuity, localEngineLaunch, localModelLabel }
}

/**
 * The display label stays in the transcript; the captured request goes to the
 * model. #55 (owner, 11 Oct 2026): the turn is the person's text -- their
 * words, then the paths of the files they attached, in ONE text item -- and
 * the native image / mention items, and nothing Codevalanche wrote. (The
 * Windows "workspace facts" item the local route appended is gone.)
 */
export function buildCodexCliNativeInput(input: {
  modelPrompt: string
  questionAnswerText: string | null
  attachmentItems: readonly unknown[]
  /** The attached documents' paths (`buildCodexCliAttachmentTurnInput`). */
  fileReferenceText?: string
}): unknown[] {
  if (input.questionAnswerText !== null) {
    // The original thread already holds its request and files.
    return [{ type: "text", text: input.questionAnswerText, text_elements: [] }]
  }
  const text = [input.modelPrompt, input.fileReferenceText ?? ""].filter(Boolean).join("\n\n")
  return [
    ...(text ? [{ type: "text", text, text_elements: [] }] : []),
    ...input.attachmentItems,
  ]
}

/** Unreviewed native commands are user input, not an old adapter's control. */
export function resolveCodexRuntimeCommandInput(input: { runtimeVersion: string | null; displayPrompt: string; modelPrompt: string; questionResume: boolean }) {
  const reviewed = input.runtimeVersion === CODEVALANCHE_CODEX_COMMAND_CATALOG_VERSION
  return {
    compactCommand: Boolean(input.runtimeVersion) && !input.questionResume && isCodexNativeCompactCommand(input.displayPrompt),
    compactArgumentsUnsupported: reviewed && !input.questionResume && /^\s*\/compact\s+\S/u.test(input.displayPrompt),
    modelPrompt: !reviewed && !input.questionResume && /^\s*\/\S/u.test(input.displayPrompt) ? input.displayPrompt : input.modelPrompt,
  }
}

export function requireCodexExactModel(model: string | undefined): string {
  if (!model) throw new Error("codex_cli_exact_binding_required")
  return model
}

function readContinuityIdentity(request: CodevalancheAgentProviderRequest) {
  const workspaceId = request.policyContext?.workspace.id?.trim() || ""
  const conversationId = request.policyContext?.workspace.conversationId?.trim() || ""
  return workspaceId && conversationId ? { workspaceId, conversationId } : null
}

