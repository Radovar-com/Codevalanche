/**
 * Codevalanche's presentation registry for native external harnesses. It records
 * what a harness declares and whether this build has a faithful adapter.
 * Codevalanche never owns credentials, configuration, permissions, tools, or an
 * execution fallback for these harnesses.
 *
 * Selection is exact: `{ modelConnectionId, modelId, harnessId }`, where the
 * model connection and the harness connection are DISTINCT authorities (a
 * local model may run through a separately installed/authenticated Claude
 * Code). Defaults derive from the DRIVER of the connection, never from the
 * model family's name, and BYOK families get a declared mapping or none —
 * nothing is inferred, nothing falls back silently.
 */

import type { CodevalancheAgentProviderExecutor } from "../agent/codevalancheAgentRunOwner.ts"
import {
  listCodevalancheApiKeyGatewayDriverIdsForHarness,
  resolveCodevalancheApiKeyHarnessGateway,
} from "./codevalancheApiKeyHarnessGateways.ts"
import {
  resolveCodevalancheComposerFollowUpCapability,
  type CodevalancheComposerFollowUpBehavior,
  type CodevalancheComposerFollowUpCapability,
} from "./codevalancheComposerFollowUpContract.ts"
import {
  hasCodevalancheHarnessNativeFollowUpInputAdapter,
  hasCodevalancheHarnessNativeQuestionResumeAdapter,
  readCodevalancheHarnessLiveInputExtras,
} from "./codevalancheHarnessRuntimeAdapters.ts"

// The harness id vocabulary lives in a leaf module so schemas can name it
// without importing the registry's runtime adapters.
import { CODEVALANCHE_HARNESS_IDS, type CodevalancheHarnessId } from "./codevalancheHarnessIds.ts"
export { CODEVALANCHE_HARNESS_IDS, type CodevalancheHarnessId }

type CodevalancheHarnessIntegration =
  /** The harness executes runs through a shipped Codevalanche provider today. */
  | "integrated"
  /**
   * Pinned and accepted, but no executor is wired yet: selecting it must
   * refuse with this status, never silently reroute (Stage A `integration-
   * blocked` from the repaired qualification protocol).
   */
  | "integration_blocked"

export type CodevalancheHarnessDescriptor = {
  readonly id: CodevalancheHarnessId
  readonly label: string
  /** Which local protocol facade this harness consumes for LOCAL models. */
  readonly localWireProtocol: "anthropic_messages" | "openai_responses" | "chat_completions"
  readonly integration: CodevalancheHarnessIntegration
  /**
   * How the harness BYTES reach a user, which is not the same question as
   * whether Codevalanche can execute it.
   *
   * `bundled` — staged into the installer by a prepare script plus an
   *   extraResources entry, so an installed app carries the bytes. Codex.
   * `external_install_required` — Codevalanche RESOLVES an existing installation and
   *   never ships one. Claude Code is found through an explicit override, the
   *   npm-global executable, or PATH (codevalancheDesktopClaudeCliAuth.ts), and the
   *   installer contains no Claude bytes at all. Calling this `packaged` was
   *   wrong: a user with no Claude Code installed has no harness, and the
   *   product must say so rather than imply the installer provides it.
   * `on_demand` — Codevalanche owns a signed runtime-pack installation path,
   *   but the base installer carries metadata only and no executable bytes.
   * `development_only` — the harness runs from a checkout that exists on a
   *   developer machine and is deliberately NOT an installer input. An
   *   installed app can select it and every run is refused by the provider,
   *   which is honest but useless if the picker presented it as shipping.
   */
  readonly packagedAvailability: "bundled" | "on_demand" | "external_install_required" | "development_only"
  /**
   * Exact upstream pin for externally sourced harnesses; null for harnesses
   * Codevalanche reaches through their own installed CLI. A pin names the only
   * version Codevalanche will host — deep imports into a pinned package are
   * forbidden (public adapter surface only).
   */
  readonly upstreamPin: {
    readonly package: string
    readonly version: string
    /** Exact upstream commit the version tag resolves to — the real pin. */
    readonly commit?: string
    readonly source?: string
  } | null
  readonly installation: {
    readonly detection: "runtime_resolver" | "bundled_path" | "pinned_checkout"
    readonly officialSource: { readonly url: string; readonly integrity: "publisher" | "codevalanche_pin" }
  }
  readonly lifecycle: Readonly<Record<
    "start" | "stop" | "restart" | "resume" | "cancel",
    "native" | "abort_active_run" | "new_session" | "unsupported"
  >>
  readonly version: {
    readonly source: "cli_probe" | "codevalanche_pin" | "upstream_pin"
    readonly cliId: "codex" | "claude" | "gemini" | "zcode" | null
    readonly pinned: string | null
  }
  readonly update: {
    readonly strategy: "codevalanche-managed" | "self-managed" | "package-manager" | "guidance-only" | "unsupported"
    readonly artifactName: string
    readonly sourceUrl: string | null
    readonly notifyUser: boolean
    readonly restart: "harness" | "codevalanche" | "none"
  }
  readonly instances: {
    readonly multipleConfigurations: boolean
    readonly multipleAccounts: boolean
    readonly configurationAuthority: "provider_profiles" | "harness" | "pinned_composition"
  }
  readonly compatibility: {
    readonly operatingSystems: readonly ("win32" | "darwin" | "linux")[]
  }
  readonly errors: readonly ["absent", "incompatible", "authentication_expired", "update_failed"]
  readonly authentication: {
    readonly authority: "harness"
    /** Secrets stay in the harness/profile/Electron custody that already owns them. */
    readonly secretCustody: "external"
  }
  readonly discovery: {
    readonly capabilities: "harness-native" | "adapter-observed"
    readonly models: "harness-native" | "connection-native" | "pinned-composition"
  }
  /**
   * What this harness will accept from a user WHILE a turn is running, and
   * whether a question it asked can be resumed without the user.
   *
   * Both fields are declarations, and both default to refusal by being spelled
   * `unsupported` rather than omitted — a harness that has not been proven to
   * own these operations must read as a denial at a glance, not as a gap
   * somebody might later mistake for "not filled in yet".
   *
   * `delivery: "native_safe_input"` is what makes the composer's "Steer when
   * supported" option selectable. It requires an operation the HARNESS owns
   * that takes a user message during an active turn and delivers it at a
   * boundary the harness defines. Cancelling the run and resending, or
   * concatenating the message onto the next prompt, are NOT that operation:
   * they are Codevalanche simulating steering, which the product forbids.
   *
   * `questionResume: "native_safe_resume"` is what lets an eligible
   * non-critical question be continued after the configured wait. It requires
   * the harness to expose both a real pending-question state and its own
   * resume operation. Codevalanche never types an answer on the user's behalf, so
   * without that operation there is nothing safe to invoke.
   */
  readonly followUp: {
    readonly delivery: "native_safe_input" | "unsupported"
    readonly questionResume: "native_safe_resume" | "unsupported"
  }
  readonly bindings: {
    readonly compatibleCloudDriverIds: readonly string[]
    readonly localDispatchProviderId: string | null
    /**
     * The LOCAL driver ids this harness actually executes.
     *
     * Declared per harness because "has a local dispatch route" and "can run
     * THIS local driver" are different questions. Both local harnesses accept
     * only Codevalanche-served model ids byte-for-byte, so offering them for
     * `lmstudio` or `openai-compatible-local` authorises a run that is then
     * refused `local_harness_engine_only` AFTER the user chose — the exact
     * failure shape a picker exists to prevent. Empty when the harness has no
     * local route.
     */
    readonly localDispatchDriverIds: readonly string[]
    /** Router dispatch ids served by this harness, including local bindings. */
    readonly dispatchProviderIds: readonly string[]
  }
}

const REQUIRED_HARNESS_ERRORS = [
  "absent",
  "incompatible",
  "authentication_expired",
  "update_failed",
] as const

export const CODEVALANCHE_HARNESS_REGISTRY: readonly CodevalancheHarnessDescriptor[] = [
  ...(["opencode", "pi", "muse"] as const).map((id): CodevalancheHarnessDescriptor => ({
    id, label: id === "pi" ? "Pi" : id === "muse" ? "Muse Code" : "OpenCode", localWireProtocol: "chat_completions", integration: "integrated",
    packagedAvailability: "external_install_required", upstreamPin: { package: id === "pi" ? "@earendil-works/pi-coding-agent" : id === "muse" ? "muse" : "opencode-ai", version: id === "pi" ? "1.3.0" : id === "muse" ? "1.4.11-R6667.1" : "1.19.3" },
    installation: { detection: "runtime_resolver", officialSource: { url: id === "pi" ? "https://pi.dev" : id === "muse" ? "https://dev.meta.ai/docs/muse-code" : "https://opencode.ai", integrity: "publisher" } },
    lifecycle: { start: "native", stop: "abort_active_run", restart: "new_session", resume: "native", cancel: "native" },
    version: { source: "upstream_pin", cliId: null, pinned: id === "pi" ? "1.3.0" : id === "muse" ? "1.4.11-R6667.1" : "1.19.3" },
    update: { strategy: "codevalanche-managed", artifactName: id, sourceUrl: null, notifyUser: false, restart: "harness" },
    instances: { multipleConfigurations: true, multipleAccounts: true, configurationAuthority: "provider_profiles" },
    compatibility: { operatingSystems: ["win32"] }, errors: REQUIRED_HARNESS_ERRORS,
    authentication: { authority: "harness", secretCustody: "external" }, discovery: { capabilities: "harness-native", models: "connection-native" },
    // Pi owns the operation (RPC `steer`, docs/rpc-commands.md): the message
    // goes into the running turn after the tools in flight, before its next
    // model call. OpenCode and Muse expose none, so theirs stays a refusal.
    followUp: { delivery: id === "pi" ? "native_safe_input" : "unsupported", questionResume: "unsupported" },
    bindings: { compatibleCloudDriverIds: [id], localDispatchProviderId: null, localDispatchDriverIds: [], dispatchProviderIds: [id] },
  })),
  {
    id: "acp", label: "ACP", localWireProtocol: "chat_completions", integration: "integrated",
    packagedAvailability: "external_install_required", upstreamPin: null,
    installation: { detection: "runtime_resolver", officialSource: { url: "https://agentclientprotocol.com/registry", integrity: "publisher" } },
    lifecycle: { start: "native", stop: "abort_active_run", restart: "new_session", resume: "native", cancel: "native" },
    version: { source: "cli_probe", cliId: null, pinned: null },
    update: { strategy: "codevalanche-managed", artifactName: "ACP", sourceUrl: null, notifyUser: false, restart: "harness" },
    instances: { multipleConfigurations: true, multipleAccounts: false, configurationAuthority: "provider_profiles" },
    compatibility: { operatingSystems: ["win32", "darwin", "linux"] }, errors: REQUIRED_HARNESS_ERRORS,
    authentication: { authority: "harness", secretCustody: "external" },
    discovery: { capabilities: "harness-native", models: "connection-native" },
    followUp: { delivery: "unsupported", questionResume: "unsupported" },
    bindings: { compatibleCloudDriverIds: ["acp"], localDispatchProviderId: null, localDispatchDriverIds: [], dispatchProviderIds: ["acp"] },
  },
  {
    id:"zcode",label:"ZCode",localWireProtocol:"anthropic_messages",integration:"integrated",
    packagedAvailability:"external_install_required",upstreamPin:null,
    installation:{detection:"runtime_resolver",officialSource:{url:"https://zcode.z.ai/",integrity:"publisher"}},
    lifecycle:{start:"native",stop:"abort_active_run",restart:"new_session",resume:"native",cancel:"abort_active_run"},
    version:{source:"codevalanche_pin",cliId:"zcode",pinned:null},
    update:{strategy:"self-managed",artifactName:"ZCode",sourceUrl:null,notifyUser:false,restart:"harness"},
    instances:{multipleConfigurations:true,multipleAccounts:false,configurationAuthority:"harness"},
    compatibility:{operatingSystems:["win32","darwin","linux"]},errors:REQUIRED_HARNESS_ERRORS,
    authentication:{authority:"harness",secretCustody:"external"},
    discovery:{capabilities:"harness-native",models:"connection-native"},
    followUp:{delivery:"unsupported",questionResume:"unsupported"},
    bindings:{compatibleCloudDriverIds:["zai-plan"],localDispatchProviderId:null,localDispatchDriverIds:[],dispatchProviderIds:["zai-plan"]},
  },
  {
    id: "claude-code",
    label: "Claude Code",
    localWireProtocol: "anthropic_messages",
    integration: "integrated",
    // Codevalanche ships NO Claude bytes. resolveCodevalancheDesktopClaudeCliExecutable
    // prefers an explicit override, then the npm-global executable, then a
    // PATH command — and the installer config mentions "claude" zero times
    // (verified 2026-08-19). A user without Claude Code installed has no
    // harness here, however complete Codevalanche's own hosting is.
    packagedAvailability: "external_install_required",
    upstreamPin: null,
    installation: {
      detection: "runtime_resolver",
      officialSource: { url: "https://www.npmjs.com/package/@anthropic-ai/claude-code", integrity: "publisher" },
    },
    lifecycle: { start: "native", stop: "abort_active_run", restart: "new_session", resume: "native", cancel: "abort_active_run" },
    version: { source: "cli_probe", cliId: "claude", pinned: null },
    update: {
      strategy: "package-manager",
      artifactName: "@anthropic-ai/claude-code",
      sourceUrl: "https://registry.npmjs.org/@anthropic-ai/claude-code/latest",
      notifyUser: true,
      restart: "harness",
    },
    instances: { multipleConfigurations: true, multipleAccounts: true, configurationAuthority: "harness" },
    compatibility: { operatingSystems: ["win32", "darwin", "linux"] },
    errors: REQUIRED_HARNESS_ERRORS,
    authentication: { authority: "harness", secretCustody: "external" },
    discovery: { capabilities: "harness-native", models: "harness-native" },
    // Claude Code's lifecycle row already records what Codevalanche has: `stop` is
    // `abort_active_run`. Aborting is the opposite of steering — it destroys
    // the turn the message was meant to reach — so it cannot be promoted into
    // a delivery capability, and nothing else in the current binding accepts
    // mid-turn user input. Same for questions: the adapter surfaces them, and
    // has no harness-owned operation that continues one.
    // Claude Code takes further user messages on stdin while a print-mode
    // session runs (--input-format stream-json): it finishes the turn it is
    // on and takes the queued message as the next turn, in the same session.
    // That is a harness-owned delivery at a boundary the harness defines, so
    // Steer is offered; the native host writes to the live child.
    // Questions still have no harness-owned
    // resume operation.
    followUp: { delivery: "native_safe_input", questionResume: "unsupported" },
    bindings: {
      // `anthropic-cli` (the subscription) and `anthropic` (the user's own
      // Anthropic API key) are NATIVE: the harness speaks to its own vendor.
      // The gateway drivers are BYOK families whose vendor publishes an
      // Anthropic-Messages-compatible endpoint, which this same harness drives
      // through an isolated home carrying that vendor's base URL and key — the
      // exact mechanism `claude-code-local` already uses for the loopback
      // engine. The list is derived, never restated, so adding a vendor is one
      // row in `codevalancheApiKeyHarnessGateways.ts`.
      compatibleCloudDriverIds: [
        "anthropic-cli",
        "anthropic",
        ...listCodevalancheApiKeyGatewayDriverIdsForHarness("claude-code"),
      ],
      // Claude Code executing a Codevalanche-SERVED local model through the loopback
      // Anthropic Messages facade that `codevalanche-engine-control` serves at
      // POST /v1/messages. This is the local route that survives packaging:
      // the facade is in the shipped Rust binary and the CLI is a normal user
      // install, so an installed Codevalanche can actually reach it — unlike the
      // deepseek harness, whose ~1.6 GB checkout is never staged.
      localDispatchProviderId: "claude-code-local",
      // Each external endpoint must confirm native Messages support at admission.
      localDispatchDriverIds: ["creator-local", "lmstudio", "openai-compatible-local"],
      // A BYOK gateway's dispatch id IS its driver id, the shape `anthropic`
      // and `gemini` already use: the execution authority's cloud arm returns
      // the driver id as the provider id, so no new dispatch constant is
      // needed and none is invented.
      dispatchProviderIds: [
        "anthropic-cli",
        "anthropic",
        "claude-code-local",
        ...listCodevalancheApiKeyGatewayDriverIdsForHarness("claude-code"),
      ],
    },
  },
  {
    id: "codex",
    label: "Codex",
    localWireProtocol: "openai_responses",
    integration: "integrated",
    packagedAvailability: "bundled",
    upstreamPin: null,
    installation: {
      detection: "bundled_path",
      officialSource: { url: "https://www.npmjs.com/package/@openai/codex", integrity: "codevalanche_pin" },
    },
    lifecycle: { start: "native", stop: "abort_active_run", restart: "new_session", resume: "native", cancel: "abort_active_run" },
    version: { source: "cli_probe", cliId: "codex", pinned: null },
    update: {
      strategy: "codevalanche-managed",
      artifactName: "@openai/codex",
      sourceUrl: "https://registry.npmjs.org/@openai/codex/latest",
      notifyUser: true,
      restart: "codevalanche",
    },
    instances: { multipleConfigurations: true, multipleAccounts: true, configurationAuthority: "harness" },
    compatibility: { operatingSystems: ["win32", "darwin", "linux"] },
    errors: REQUIRED_HARNESS_ERRORS,
    authentication: { authority: "harness", secretCustody: "external" },
    discovery: { capabilities: "harness-native", models: "harness-native" },
    // Codex 0.152.1 app-server owns `turn/steer`: it accepts user input only
    // against the exact active `expectedTurnId` and keeps that turn alive.
    followUp: { delivery: "native_safe_input", questionResume: "unsupported" },
    bindings: {
      // `codex` (the subscription) and `openai` (the user's own OpenAI API key)
      // are NATIVE. The gateway drivers are BYOK families whose vendor publishes
      // only an OpenAI-COMPATIBLE chat endpoint, which Codex drives through a
      // generated `[model_providers.*]` entry with `wire_api = "chat"` — the
      // same mechanism `codex-local` uses for the loopback engine, pointed at a
      // vendor instead. Derived, never restated.
      compatibleCloudDriverIds: [
        "codex",
        "openai",
        ...listCodevalancheApiKeyGatewayDriverIdsForHarness("codex"),
      ],
      // Codex executing a Codevalanche-SERVED local model through the loopback
      // OpenAI Responses facade `codevalanche-engine-control` serves at POST
      // /v1/responses. `0de444e14` set this to null when the CLI-only harness
      // path landed, and the QUAL report's RC-2 recorded the consequence: the
      // picker bound every local model to Claude Code alone.
      //
      // Restoring it does NOT weaken the CLOUD account binding. The two routes
      // are separate executors: `codex`/`openai` still derive the native
      // account identity from CODEX_HOME and still refuse a run whose
      // connection id is not that account (codex_cli_exact_account_required),
      // while `codex-local` runs in a per-run isolated home with no auth.json
      // at all, because a loopback engine grant is not a subscription.
      localDispatchProviderId: "codex-local",
      // Each external server gets its own endpoint-bound adapter. Admission
      // requires Responses support and the exact model; chat-only servers refuse.
      localDispatchDriverIds: ["creator-local", "lmstudio", "openai-compatible-local"],
      dispatchProviderIds: [
        "codex",
        "openai",
        "codex-local",
        ...listCodevalancheApiKeyGatewayDriverIdsForHarness("codex"),
      ],
    },
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    // No Codevalanche-served LOCAL route exists for this harness (see bindings).
    // The declaration names the wire it would consume if one is ever built:
    // the CLI speaks Google's own generative API, which is closest to the
    // chat-completions family among the three facades Codevalanche serves.
    localWireProtocol: "chat_completions",
    integration: "integrated",
    // Codevalanche ships NO Gemini bytes. The qualification spec resolves
    // CODEVALANCHE_GEMINI_CLI_PATH, then the @google/gemini-cli npm-global
    // launcher, then the PATH command — the same three-step resolution Claude
    // Code gets — and the installer stages nothing. A user without the CLI
    // installed has no harness here, and the executability projection says so
    // rather than letting the picker imply the installer provides it.
    packagedAvailability: "external_install_required",
    upstreamPin: null,
    installation: {
      detection: "runtime_resolver",
      officialSource: { url: "https://www.npmjs.com/package/@google/gemini-cli", integrity: "publisher" },
    },
    lifecycle: { start: "native", stop: "abort_active_run", restart: "new_session", resume: "native", cancel: "abort_active_run" },
    version: { source: "cli_probe", cliId: "gemini", pinned: null },
    update: {
      strategy: "package-manager",
      artifactName: "@google/gemini-cli",
      sourceUrl: "https://registry.npmjs.org/@google/gemini-cli/latest",
      notifyUser: true,
      restart: "harness",
    },
    instances: { multipleConfigurations: true, multipleAccounts: true, configurationAuthority: "harness" },
    compatibility: { operatingSystems: ["win32", "darwin", "linux"] },
    errors: REQUIRED_HARNESS_ERRORS,
    authentication: { authority: "harness", secretCustody: "external" },
    // `harness-native` is the OWNERSHIP claim every integrated row makes and
    // this one earns: the loop, the tools, the prompts and the approval policy
    // are the CLI's own and Codevalanche writes none of them. It is not a claim
    // that a capability handshake happens — headless stream-json has none, the
    // same as Claude Code's print transport. Models come from the connection's
    // own Codevalanche catalog, which is what `connection-native` says.
    discovery: { capabilities: "harness-native", models: "connection-native" },
    // The headless transport takes the whole turn on stdin and closes. Nothing
    // accepts a user message into a turn in flight, and there is no pending
    // question state with a harness-owned resume. Both are refusals, spelled
    // out rather than omitted. A real permission round trip exists only under
    // `--experimental-acp`, which is a different transport.
    followUp: { delivery: "unsupported", questionResume: "unsupported" },
    bindings: {
      compatibleCloudDriverIds: ["gemini"],
      localDispatchProviderId: null,
      localDispatchDriverIds: [],
      dispatchProviderIds: ["gemini"],
    },
  },
  {
    id: "grok",
    label: "Grok",
    localWireProtocol: "chat_completions",
    // The former adapter generated GROK_HOME/config.toml and translated model
    // prefixes across unrelated providers. That was Codevalanche-owned execution
    // policy, not a faithful native harness contract, so legacy selections now
    // fail explicitly until a direct structured native adapter exists.
    integration: "integration_blocked",
    packagedAvailability: "development_only",
    upstreamPin: null,
    installation: {
      detection: "runtime_resolver",
      officialSource: { url: "https://x.ai/cli/stable", integrity: "publisher" },
    },
    lifecycle: { start: "native", stop: "abort_active_run", restart: "new_session", resume: "native", cancel: "abort_active_run" },
    version: { source: "codevalanche_pin", cliId: null, pinned: null },
    update: {
      strategy: "guidance-only",
      artifactName: "Grok Build",
      sourceUrl: "https://x.ai/cli/stable",
      notifyUser: true,
      restart: "none",
    },
    instances: { multipleConfigurations: true, multipleAccounts: true, configurationAuthority: "harness" },
    compatibility: { operatingSystems: ["win32"] },
    errors: REQUIRED_HARNESS_ERRORS,
    authentication: { authority: "harness", secretCustody: "external" },
    discovery: { capabilities: "harness-native", models: "harness-native" },
    // `integration_blocked`: there is no executor, so there is no live turn to
    // steer and no question to resume. Declared rather than omitted so the row
    // stays exhaustive if the harness is ever unblocked.
    followUp: { delivery: "unsupported", questionResume: "unsupported" },
    bindings: {
      compatibleCloudDriverIds: [],
      localDispatchProviderId: null,
      localDispatchDriverIds: [],
      dispatchProviderIds: [],
    },
  },
  {
    id: "deepseek-harness",
    label: "DeepSeek Harness",
    localWireProtocol: "chat_completions",
    // Unblocked once the ACP transport could faithfully relay the harness's own
    // permission flow: `session/request_permission` is now surfaced through the
    // native approval contract (Allow once / Deny) instead of being answered by
    // a hard-coded read-only/reject policy derived from the permission mode.
    // That was the stated precondition, and it is the whole of what changed —
    // the loop, the tools and the prompts remain the harness's own.
    //
    // `integrated` means Codevalanche ships an executor for it. It does NOT mean the
    // harness bytes ship: see packagedAvailability below, which still keeps this
    // off the picker in an installed build.
    integration: "integrated",
    // The pinned checkout is ~1.6 GB across ~71k files with its own .git, so it
    // is provisioned per machine (scripts/provision-deepseek-harness.mjs) and
    // deliberately never staged into the installer. Measured 2026-08-19: an
    // installed build resolves no harness entry and every run is refused with
    // deepseek_harness_unavailable. Marking it here is what stops the product
    // from OFFERING it as though the bytes shipped.
    packagedAvailability: "development_only",
    // CONCRETE pin (owner mandate 2026-08-18): the newest upstream release at
    // pin time, resolved to its exact commit. Not on npm — the source is the
    // GitHub repository; bringing the package in stays a separate dependency
    // approval, and integration stays blocked until the hosted adapter exists.
    upstreamPin: {
      package: "deepseek-harness",
      version: "dsh-v0.1.0-rc.7",
      commit: "99f6f02fecdb7dff40c3fbc9470f5907c29f74ca",
      source: "github:deepseek-ai/deepseek-harness",
    },
    installation: {
      detection: "pinned_checkout",
      officialSource: { url: "https://github.com/deepseek-ai/deepseek-harness", integrity: "codevalanche_pin" },
    },
    lifecycle: { start: "native", stop: "abort_active_run", restart: "new_session", resume: "unsupported", cancel: "native" },
    version: { source: "upstream_pin", cliId: null, pinned: "dsh-v0.1.0-rc.7" },
    update: {
      strategy: "guidance-only",
      artifactName: "deepseek-harness",
      sourceUrl: "https://github.com/deepseek-ai/deepseek-harness/releases",
      notifyUser: false,
      restart: "none",
    },
    instances: { multipleConfigurations: true, multipleAccounts: false, configurationAuthority: "pinned_composition" },
    compatibility: { operatingSystems: ["win32", "darwin", "linux"] },
    errors: REQUIRED_HARNESS_ERRORS,
    authentication: { authority: "harness", secretCustody: "external" },
    discovery: { capabilities: "harness-native", models: "pinned-composition" },
    // ACP gives this harness a real native permission flow, which is why it was
    // unblocked — but a permission request is one of the categories that is
    // never auto-continued anyway, and the transport carries no operation that
    // delivers a fresh user message into a prompt already in flight.
    followUp: { delivery: "unsupported", questionResume: "unsupported" },
    bindings: {
      compatibleCloudDriverIds: [],
      localDispatchProviderId: "deepseek-harness-local",
      // `resolveDeepseekHarnessLocalModelTag` accepts only `creator-local:` and
      // `grok-build:`; `grok-build` belongs to the still-blocked grok row.
      localDispatchDriverIds: ["creator-local"],
      dispatchProviderIds: ["deepseek-harness-local"],
    },
  },
]

type CodevalancheHarnessRuntimeBindings = Partial<Record<
  CodevalancheHarnessId,
  Readonly<Record<string, CodevalancheAgentProviderExecutor>>
>>

export type CodevalancheHarnessRuntimeRegistry = {
  readonly resolve: (dispatchProviderId: string) => CodevalancheAgentProviderExecutor | null
}

/**
 * Binds an exact declared dispatch id to its exact native adapter. There is no
 * harness-wide or neighboring-provider fallback.
 */
export function createCodevalancheHarnessRuntimeRegistry(
  bindings: CodevalancheHarnessRuntimeBindings,
): CodevalancheHarnessRuntimeRegistry {
  return Object.freeze({
    resolve(dispatchProviderId: string): CodevalancheAgentProviderExecutor | null {
      const harnessId = resolveCodevalancheHarnessForDispatch(dispatchProviderId)
      if (!harnessId) return null
      return bindings[harnessId]?.[dispatchProviderId] ?? null
    },
  })
}

export function resolveCodevalancheHarnessForDispatch(dispatchProviderId: string): CodevalancheHarnessId | null {
  return CODEVALANCHE_HARNESS_REGISTRY.find(
    (descriptor) => descriptor.bindings.dispatchProviderIds.includes(dispatchProviderId),
  )?.id ?? null
}

export function isCodevalancheHarnessCloudDriverCompatible(
  harnessId: CodevalancheHarnessId,
  driverId: string,
): boolean {
  return findCodevalancheHarness(harnessId)?.bindings.compatibleCloudDriverIds.includes(driverId) ?? false
}

export function resolveCodevalancheHarnessForCliId(cliId: string): CodevalancheHarnessDescriptor | null {
  return CODEVALANCHE_HARNESS_REGISTRY.find((descriptor) => descriptor.version.cliId === cliId) ?? null
}

const CODEVALANCHE_HARNESS_UPDATE_SOURCE_TIMEOUT_MS = 5_000
const CODEVALANCHE_HARNESS_UPDATE_SOURCE_MAX_BYTES = 256 * 1024

export type CodevalancheHarnessUpdateSourceFetch = (
  url: string,
  init: { readonly signal: AbortSignal; readonly headers: Record<string, string> },
) => Promise<{
  readonly ok: boolean
  readonly status: number
  text(): Promise<string>
}>

/** Bounded, anonymous observation of the update source declared by one row. */
export async function fetchCodevalancheHarnessLatestVersion(input: {
  readonly sourceUrl: string
  readonly fetchImpl?: CodevalancheHarnessUpdateSourceFetch
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}): Promise<string | null> {
  const controller = new AbortController()
  const timeout = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? CODEVALANCHE_HARNESS_UPDATE_SOURCE_TIMEOUT_MS,
  )
  const abortFromCaller = () => controller.abort()
  input.signal?.addEventListener("abort", abortFromCaller)
  try {
    const response = await (input.fetchImpl ?? (globalThis.fetch as unknown as CodevalancheHarnessUpdateSourceFetch))(
      input.sourceUrl,
      {
        signal: controller.signal,
        headers: { accept: "application/vnd.npm.install-v1+json, application/json" },
      },
    )
    if (!response.ok) return null
    const body = await response.text()
    if (body.length > CODEVALANCHE_HARNESS_UPDATE_SOURCE_MAX_BYTES) return null
    return readCodevalancheHarnessVersionDocument(body)
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
    input.signal?.removeEventListener("abort", abortFromCaller)
  }
}

export function readCodevalancheHarnessVersionDocument(body: string): string | null {
  const exactVersion = (value: unknown): string | null => {
    const version = typeof value === "string" ? value.trim() : ""
    return version.length <= 128
      && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)
      ? version
      : null
  }
  try {
    const parsed = JSON.parse(body) as { version?: unknown }
    return exactVersion(parsed.version)
  } catch {
    // x.ai's official `/cli/stable` source is deliberately a five-byte plain
    // version document; accept only an exact version, never arbitrary text.
    return exactVersion(body)
  }
}

export function findCodevalancheHarness(id: string): CodevalancheHarnessDescriptor | null {
  return CODEVALANCHE_HARNESS_REGISTRY.find((descriptor) => descriptor.id === id) ?? null
}

/**
 * How the named harness accepts a mid-run message. An unknown id is
 * `"unsupported"`, not an error: the caller is asking whether it may offer
 * Steer, and "I have never heard of this harness" answers that question.
 */
function resolveCodevalancheHarnessFollowUpDelivery(
  harnessId: string | null | undefined,
): "native_safe_input" | "unsupported" {
  if (!harnessId) return "unsupported"
  const descriptor = findCodevalancheHarness(harnessId)
  return descriptor?.followUp.delivery === "native_safe_input"
    && hasCodevalancheHarnessNativeFollowUpInputAdapter(harnessId)
    ? "native_safe_input"
    : "unsupported"
}

/** Resolve the composer's effective behavior from one fully verified harness binding. */
export function resolveCodevalancheComposerFollowUpCapabilityForHarness(
  harnessId: string | null | undefined,
  preference: CodevalancheComposerFollowUpBehavior,
): CodevalancheComposerFollowUpCapability {
  const delivery = resolveCodevalancheHarnessFollowUpDelivery(harnessId)
  return resolveCodevalancheComposerFollowUpCapability({
    preference,
    harnessLabel: harnessId ? findCodevalancheHarness(harnessId)?.label ?? null : null,
    delivery,
    nativeInputAdapter: hasCodevalancheHarnessNativeFollowUpInputAdapter(harnessId),
  })
}

/**
 * What a live run of the named harness takes while it works, for the composer
 * (read beside `resolveCodevalancheComposerFollowUpCapabilityForHarness`):
 * `steer` (words into the running turn), `steerAttachments` (files with them,
 * in the same turn), `steerNow` (stop and redirect: the running turn ends early
 * and the message starts the next one, in one request -- `mode: "now"` on the
 * steer route). Every flag is false for a harness without live input.
 */
export function resolveCodevalancheHarnessLiveInputCapability(harnessId: string | null | undefined): {
  readonly steer: boolean
  readonly steerAttachments: boolean
  readonly steerNow: boolean
} {
  const steer = resolveCodevalancheHarnessFollowUpDelivery(harnessId) === "native_safe_input"
  const extras = readCodevalancheHarnessLiveInputExtras(harnessId)
  return { steer, steerAttachments: steer && extras.steerAttachments, steerNow: steer && extras.steerNow }
}

/** Whether the named harness owns an operation that resumes its own question. */
function harnessSupportsCodevalancheSafeQuestionResume(
  harnessId: string | null | undefined,
): boolean {
  if (!harnessId) return false
  return findCodevalancheHarness(harnessId)?.followUp.questionResume === "native_safe_resume"
    && hasCodevalancheHarnessNativeQuestionResumeAdapter(harnessId)
}

/**
 * Every harness that could make "Steer when supported" a real choice.
 *
 * The Settings option is global while the capability is per-harness, so the
 * setting is offered when at least one INTEGRATED harness declares native safe
 * input. An `integration_blocked` row is excluded because it cannot execute a
 * run at all, and a setting whose only justification is a harness nobody can
 * select is a control that does nothing. An empty list is the honest current
 * answer for this build, and the Settings UI says so rather than presenting a
 * choice it would then have to walk back at send time.
 */
export function listCodevalancheHarnessesWithNativeSteering(): readonly CodevalancheHarnessDescriptor[] {
  return CODEVALANCHE_HARNESS_REGISTRY.filter(
    (descriptor) =>
      descriptor.integration === "integrated"
      && resolveCodevalancheHarnessFollowUpDelivery(descriptor.id) === "native_safe_input",
  )
}

/**
 * Every harness that could actually continue one of its own questions.
 *
 * The same shape as the steering list, and for the same reason: the setting is
 * global, the capability is per-harness, and a toggle that can never fire is a
 * facade. When this list is empty the Settings row says so instead of offering
 * a countdown that would never count.
 */
export function listCodevalancheHarnessesWithSafeQuestionResume(): readonly CodevalancheHarnessDescriptor[] {
  return CODEVALANCHE_HARNESS_REGISTRY.filter(
    (descriptor) =>
      descriptor.integration === "integrated"
      && harnessSupportsCodevalancheSafeQuestionResume(descriptor.id),
  )
}

/**
 * The declared default harness for a connection's driver. API-key connections
 * are first-class but remain distinct from subscription sessions; each mapping
 * below names the one integrated harness that can execute that driver's wire.
 * Returning null is still a refusal to guess for an undeclared driver.
 */
export function resolveDefaultCodevalancheHarnessForDriver(driverId: string): CodevalancheHarnessId | null {
  if (driverId === "anthropic-cli") return "claude-code"
  if (driverId === "codex") return "codex"
  if (driverId === "anthropic") return "claude-code"
  if (driverId === "openai") return "codex"
  // Gemini's NATIVE harness, pinned rather than left to registry list order.
  // A Codex fallback over Google's OpenAI-compatibility layer was investigated
  // on 2026-09-11 and is NOT possible without a harness-scoped dispatch id —
  // see the note in `codevalancheApiKeyHarnessGateways.ts`. Pinning it here
  // means a later gateway row cannot silently take the default away from the
  // real CLI on a machine that has it.
  if (driverId === "gemini") return "gemini-cli"
  // A BYOK family whose vendor publishes a compatible endpoint falls out of
  // the search below: its harness's `compatibleCloudDriverIds` is derived from
  // `codevalancheApiKeyHarnessGateways.ts`, so there is one authority for
  // "which harness drives this vendor" and the default cannot drift from the
  // launch that then has to honour it.
  const declared = CODEVALANCHE_HARNESS_REGISTRY.find(
    (descriptor) => descriptor.bindings.compatibleCloudDriverIds.includes(driverId),
  )
  if (declared) return declared.id
  // LOCAL drivers (owner decision 2026-08-29, plug-and-play): the default is
  // the first integrated harness that DECLARES it executes this local driver
  // and whose bytes an installed app can actually reach. Without this, a local
  // model left the models route with no modelChoice at all, the picker had no
  // harness submenu to offer, and Send refused with "Select the exact account,
  // model, and native harness" — a dead end the user could not resolve.
  // Today this resolves to Claude Code for `creator-local`; when a second
  // local binding lands (Codex), the measured-best pair should pick instead.
  const localDefault = CODEVALANCHE_HARNESS_REGISTRY.find(
    (descriptor) =>
      descriptor.integration === "integrated"
      && descriptor.bindings.localDispatchProviderId !== null
      && descriptor.bindings.localDispatchDriverIds.includes(driverId)
      && descriptor.packagedAvailability !== "development_only",
  )
  if (localDefault) return localDefault.id
  return null
}

/**
 * A harness/driver pair that no executor in this build can serve, with the
 * reason. Returned instead of silently dropping the family from the offer:
 * `integration_blocked` is a statement, an empty list is a shrug.
 */
export type CodevalancheHarnessBlockedCombination = {
  readonly harnessId: CodevalancheHarnessId
  readonly reason: "integration_blocked"
  readonly detail: string
}

/**
 * Why a driver cannot reach a harness, for every driver that has no candidate.
 *
 * ALL THE NAMED ROWS ARE GONE, and the honest answer today is an empty list for
 * every driver in the catalog. Each row was true when it was written:
 *
 *   - `deepseek` / `zai` "would need a protocol gateway before any harness
 *     could drive them" — false since 2026-09-11: both vendors publish an
 *     Anthropic-Messages-compatible endpoint and Claude Code drives it
 *     (`codevalancheApiKeyHarnessGateways.ts`).
 *   - `grok` / `moonshot` were blamed on the withdrawn Grok Build adapter.
 *     `moonshot` joined the Claude Code gateways and `grok` joined the Codex
 *     ones over xAI's documented OpenAI-compatible endpoint; the legacy `grok`
 *     harness is still `integration_blocked` and still never executes anything,
 *     which is the part of that sentence that mattered.
 *   - `zai-plan` never reached the arm that named it: the ZCode harness
 *     declares it, so the guard below answered first.
 *   - `gemini` left earlier, for the same guard.
 *
 * The function stays because the QUESTION stays: a driver added tomorrow with
 * no compatible endpoint must be able to say so rather than vanish from the
 * offer. It answers from the registry now instead of from a hand-kept list that
 * went stale twice.
 */
export function listBlockedCodevalancheHarnessCombinationsForDriver(
  driverId: string,
): readonly CodevalancheHarnessBlockedCombination[] {
  if (listSelectableCodevalancheHarnessesForDriver(driverId).length > 0) return []
  if (resolveCodevalancheApiKeyHarnessGateway(driverId)) return []
  return []
}

/**
 * Which harnesses a driver may be executed by.
 *
 * `isHarnessExecutable` is the EXECUTABILITY gate, injected rather than probed
 * here on purpose: this module is pure data and is imported by the picker, a
 * client component that has no filesystem. A host that CAN look at the disk
 * (an API route, the Electron main process) passes a probe and stops the
 * picker advertising a harness whose runtime is not actually runnable; without
 * one, the answer is the declaration alone. Omitting the probe is therefore a
 * caller's decision to trust the declaration, never a silent widening here.
 */
export function listSelectableCodevalancheHarnessesForDriver(
  driverId: string,
  options?: { readonly isHarnessExecutable?: (harnessId: CodevalancheHarnessId) => boolean },
): readonly CodevalancheHarnessId[] {
  const isExecutable = options?.isHarnessExecutable
  const admit = (ids: readonly CodevalancheHarnessId[]) => (
    isExecutable ? ids.filter((id) => isExecutable(id)) : ids
  )
  const LOCAL_DRIVER_IDS = ["creator-local", "lmstudio", "openai-compatible-local"]
  if (LOCAL_DRIVER_IDS.includes(driverId)) {
    return admit(CODEVALANCHE_HARNESS_REGISTRY
      .filter((descriptor) => descriptor.integration === "integrated"
        && descriptor.bindings.localDispatchProviderId
        // EXACT, not "is a local driver". A harness is offered for the local
        // drivers it declares it executes, so the picker cannot hand the user a
        // combination the provider refuses one click later.
        && descriptor.bindings.localDispatchDriverIds.includes(driverId))
      .map((descriptor) => descriptor.id))
  }
  return admit(CODEVALANCHE_HARNESS_REGISTRY
    .filter((descriptor) => descriptor.integration === "integrated"
      && descriptor.bindings.compatibleCloudDriverIds.includes(driverId))
    .map((descriptor) => descriptor.id))
}

/**
 * The harnesses a driver can be executed by that an INSTALLED app can actually
 * reach. That includes `external_install_required` — Claude Code is genuinely
 * usable in a shipped build once the user has installed it — and excludes
 * `development_only`, whose bytes exist only in a checkout.
 */
export function listPackagedSelectableCodevalancheHarnessesForDriver(
  driverId: string,
  options?: { readonly isHarnessExecutable?: (harnessId: CodevalancheHarnessId) => boolean },
): readonly CodevalancheHarnessId[] {
  return listSelectableCodevalancheHarnessesForDriver(driverId, options).filter(
    (id) => findCodevalancheHarness(id)?.packagedAvailability !== "development_only",
  )
}

class CodevalancheHarnessSelectionError extends Error {
  readonly code: "unknown_harness" | "harness_integration_blocked"

  constructor(code: "unknown_harness" | "harness_integration_blocked", harnessId: string) {
    super(
      code === "unknown_harness"
        ? `Unknown harness: ${harnessId}. Codevalanche hosts exactly ${CODEVALANCHE_HARNESS_IDS.join(", ")}.`
        : `${harnessId} is pinned but has no wired executor yet; the selection is refused, never rerouted.`,
    )
    this.name = "CodevalancheHarnessSelectionError"
    this.code = code
  }
}

/** Validate an EXPLICIT harness selection. Refuses unknown ids and blocked integrations. */
export function assertCodevalancheHarnessSelectable(harnessId: string): CodevalancheHarnessDescriptor {
  const descriptor = findCodevalancheHarness(harnessId)
  if (!descriptor) throw new CodevalancheHarnessSelectionError("unknown_harness", harnessId)
  if (descriptor.integration === "integration_blocked") {
    throw new CodevalancheHarnessSelectionError("harness_integration_blocked", harnessId)
  }
  return descriptor
}
