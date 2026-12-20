import type { CodevalancheSteerPickup } from "../../../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import type { ClaudeCliToolTrace } from "./claudeCliToolTrace.ts"

export type ClaudeCliStreamCollectorOptions = {
    sensitiveSessionIds?: readonly (string | null | undefined)[]
    /**
     * Exact subscription type from the verified official Claude auth-status
     * marker. Stream output never infers a plan from model or token data.
     */
    planTier?: string | null
    /**
     * The bound provider connection this run executes as, for the usage
     * store's per-account rows. Null keeps the provider-scoped row only.
     */
    usageConnectionId?: string | null
    /** Only native subscription runs may update the subscription quota store. */
    publishSubscriptionUsage?: boolean
    /**
     * The environment the run's credential actually resolved from — the
     * profile-substituted one on a multi-account run. Defaulting to
     * process.env would fingerprint the DEFAULT account's credential for a
     * profile run, and the store's credential-mismatch door would then clear
     * the profile's own reading.
     */
    usageEnv?: Record<string, string | undefined>
    /**
     * "profile" marks a run on a NON-active additional account: its reading
     * updates only its own per-account row, never the active-credential view.
     */
    usageConnectionScope?: "active" | "profile"
    /**
     * Asked on every successful `result` frame. "continue" means a further
     * user message is already queued on the child's stdin and the session will
     * run another turn, so this result is a turn boundary rather than the end
     * of the run; "finish" (the default) keeps the single-turn behavior.
     */
    onTurnResult?: (state: Readonly<{ pendingBackgroundTaskCount: number; queuedTurnCount: number; originKind: string | null }>) => "continue" | "finish"
    /**
     * C5: the harness is WORKING (an inference frame, a user/tool frame or a
     * new session header) -- the same frames that end a background hold. The
     * stream flow uses it to tell a running turn from an idle child.
     */
    onHarnessWorking?: () => void
    /**
     * F-6: called on a `result` frame whose `is_error` is true.
     *
     * A FAILED turn is never continued, so `onTurnResult` is deliberately not
     * asked — but the child still has to be told the conversation is over.
     * With `--input-format stream-json` and an open stdin the CLI keeps
     * reading forever after an error result: it never exits, the run never
     * settles, and `tool.failed`/`run.failed` are never reached. This is the
     * hook that closes the child's stdin on that path.
     */
    onTerminalFailure?: () => void
    keepsBackgroundAgents?: () => boolean // owner, 11 Oct 2026: the child is kept with its background agents (after a Stop too: perTaskStopAffordance)
    /** Called only after the native init frame matches the requested model/session. */
    onSessionBound?: (identity: { sessionId: string; modelId: string }) => void
    /**
     * Audit B, D1/D4: the init frame's `mcp_servers` list, `[{ name, status }]`,
     * exactly as Claude Code published it. It is the only place the harness
     * says whether a server it was handed actually started; the caller decides
     * which of them it passed and what the user is told.
     */
    onInitMcpServers?: (mcpServers: unknown) => void
    /**
     * R3 (10 Oct 2026): the init frame's `slash_commands`, exactly as Claude
     * Code listed them for this run (MCP prompts and plugin commands included).
     * The caller keeps the names for the slash menu of the same binding.
     */
    onInitSlashCommands?: (slashCommands: unknown) => void
    launchPermissionMode?: string | null // #54 (owner, 11 Oct 2026): launched with none (or "Harness default"), init's `permissionMode` is the harness's own
    /**
     * The turn's first model output, once: the first streamed delta (text,
     * thinking or tool input) or, without partial messages, the first
     * assistant message. A reporter for the run trace's `first_token`; it is
     * handed a code, never the text.
     */
    onFirstModelOutput?: (source: "text_delta" | "thinking_delta" | "tool_input_delta" | "assistant_message") => void
    /** S2 shadow validation: once per frame type the stream-json validator disagreed with (a code, never content). */
    onShadowValidationFailure?: (frameType: string) => void
    /** Voice dialogue accepts output only after Claude attests to an empty tool inventory. */
    requireEmptyToolInventory?: boolean
    onRestrictedToolViolation?: () => void
    /**
     * F-7: called on the FIRST `system/api_retry` frame whose HTTP status can
     * never change on its own (a rejected credential, a malformed request, a
     * route that does not exist). Claude Code retries such a status up to ten
     * times over about three minutes even when the answer carried
     * `x-should-retry: false`, so a permanent refusal reads as a three-minute
     * hang. A caller that knows the endpoint is deterministic (the loopback
     * engine) uses this to end the run at the first frame instead.
     */
    onNonRetryableTransportError?: (input: {
      readonly status: number | null
      readonly code: string | null
      readonly reason: string
    }) => void
    /**
     * W4-F1: called on EVERY `system/api_retry` frame, including the ones the
     * hook above cannot classify.
     *
     * Measured on the wave-4 acceptance binary: `engine-control` was killed by
     * pid mid-run and the Claude Code CLI reported the dead loopback endpoint
     * as `{"attempt":N,"max_retries":10,"retry_delay_ms":32157,
     * "error_status":null,"error":"unknown"}` — no status, no code, nothing to
     * classify — then worked through its whole budget. The run failed with the
     * right reason (`local_engine_unavailable`) 181.26 s after the engine died.
     *
     * The product cannot classify what the harness will not describe. It CAN
     * look at the endpoint itself, which is the loopback engine it started, so
     * a caller on that route uses this hook to ask whether the engine is still
     * there and to end the run on the first frame where it is not. On the cloud
     * routes nothing subscribes and the harness's ladder is untouched.
     */
    onTransportRetryFrame?: (input: {
      readonly attempt: number | null
      readonly status: number | null
      readonly code: string | null
      readonly reason: string
    }) => void
    /**
     * Q83 (lot D — D6): the provider this run's requests go to, as the person
     * knows it ("Z.ai", "DeepSeek", "Anthropic"). Carried on every transport
     * envelope so the status line can say WHO is limiting requests. Absent on
     * the local routes, which keep their own wording.
     */
    providerLabel?: string | null
    /**
     * F-12: called when a steered message is proven to have been CONSUMED.
     *
     * Claude Code publishes nothing on its stream when it takes a mid-turn
     * stdin message — it folds the text into the next model request as a
     * system note, which never reaches this collector. So the pickup is
     * decided here, from the frames that DO arrive: a turn that produced
     * another assistant message after the write is a turn that acted on it.
     */
    onSteerPickedUp?: (pickup: CodevalancheSteerPickup) => void
    /** The selected CLI echoes stdin user messages at its native consumption boundary. */
    replayUserMessages?: boolean
    expectedIdentity?: Readonly<{
      modelId: string
      sessionId: string
      abort: () => void
    }>
    /**
     * When the CALLER spawned the child, on Codevalanche's clock.
     *
     * Required for Codevalanche-side timing and deliberately not defaulted to
     * "collector construction": measuring from here would silently exclude
     * however long the caller spent between spawning and wiring stdout, which
     * is precisely the Codevalanche-side overhead this benchmark is trying to see.
     * Absent, Codevalanche reports null rather than a number it cannot justify.
     */
    spawnedAtMs?: number
    /** Speed part E: a run-trace line per top-level tool call and result (claudeCliToolTrace.ts). */
    traceTool?: ClaudeCliToolTrace
    /**
     * W3-F4 / W3-F5: this run executes on a Codevalanche-SERVED local model
     * over the loopback facade, and the numbers Claude Code reports ABOUT
     * ITSELF are not facts about that engine.
     *
     * Measured on the wave-3 acceptance binary, three completed local runs on
     * `deepseek-r1:14b`: every one recorded `effectiveWindowTokens 200000`
     * with `source: provider_reported`, plus `contextWindow 200000`,
     * `maxOutputTokens 32000`, `provider firstParty` and a
     * `totalCostUsd` of 0.0409-0.0533 — cloud pricing and a cloud window
     * applied to a model running on the user's own GPU, while the SAME build
     * published 8,192 effective / 32,768 maximum for it before the run.
     *
     * Absent (the cloud routes) nothing here changes: the wire's own
     * `modelUsage[*].contextWindow` and the harness's cost stay authoritative,
     * because on those routes they are the truth.
     */
    localEngine?: {
      /** What this machine's load plan actually gives the model. */
      readonly effectiveWindowTokens: number | null
      /** The model's declared maximum, used only when the effective is unknown. */
      readonly maxWindowTokens: number | null
    } | null
    /** External loopback services do not attest whether their backing inference is billed. */
    externalLocalServer?: boolean
    /**
     * #52 (owner, 11 Oct 2026): the run's route and selection. A native cloud
     * route remembers the window (and output ceiling) Claude Code reports per
     * model and starts the meter from it; on a vendor gateway Claude Code's
     * window is its own guess about a model it does not know, so none is reported.
     */
    modelWindowRoute?: { readonly credentialRoute: string; readonly selectedModelId: string } | null
    /** Injectable clock; the tests need determinism, the product needs Date.now. */
    now?: () => number
  }
