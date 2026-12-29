/**
 * How an API-KEY (BYOK) provider reaches a native CLI harness.
 *
 * THE DEFECT THIS ANSWERS (owner, 2026-09-11, installed 0.2.7148). A DeepSeek
 * key was saved in Settings and loaded into the sidecar — `main.log` said so
 * — and no DeepSeek model could be selected in the composer. Same for Z.ai. The
 * cause was structural, not a bug in the key path: the composer executes every
 * model through a CLI harness bound to a DRIVER
 * (`codevalancheHarnessRegistry.ts`), only `anthropic`/`openai` (and the two
 * subscription drivers) had such a binding, and a driver with no harness leaves
 * the models route with NO `modelChoice` at all — the picker then has nothing
 * exact to select and Send refuses. The vendors' own HTTP text runtimes
 * (`lib/ai/providers/*Runtime.ts`) are a different road that the composer does
 * not travel.
 *
 * THE RULE, not the special case (owner, same day): "If I choose to connect
 * with an API key instead of a subscription, the composer should bring out the
 * models that are available once that key is connected." So this module is a
 * TABLE, one row per API-key driver, and every consumer reads the table rather
 * than restating the vendor:
 *
 *   - `codevalancheHarnessRegistry.ts`  — `compatibleCloudDriverIds` and the
 *     dispatch ids each harness serves, so the models route can bind a
 *     `modelChoice` and the execution authority can ratify it.
 *   - the harness LAUNCH (`claudeCliExternalAgentProvider.ts` /
 *     `codexCliExternalAgentProvider.ts`) — base URL, credential env key and
 *     the wire model id, written into an ISOLATED harness home so the user's
 *     own Anthropic/OpenAI credentials never travel to a third-party endpoint.
 *   - the truthful refusal for a driver with no published compatible endpoint.
 *
 * Adding a vendor later is one row here.
 *
 * WHY A GATEWAY WORKS AT ALL. Every vendor below publishes an endpoint that
 * speaks somebody else's protocol: an Anthropic Messages endpoint (which Claude
 * Code drives with `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`) or an
 * OpenAI-compatible Responses endpoint (which Codex drives through a
 * `[model_providers.*]` entry with `base_url`, `wire_api` and `env_key`). That
 * is the SAME mechanism `claude-code-local` and `codex-local` already use for
 * Codevalanche's loopback engine — see `claudeCliLocalEngineHome.ts` and
 * `codexCliLocalEngineHome.ts`, whose isolation this reuses rather than copies.
 *
 * EVIDENCE. Each row names the official vendor page it was transcribed from and
 * the date it was read. None of them was exercised against a live key in this
 * lane — this machine holds no credential for any of them — so every row is
 * `attested`, not `verified`. What that costs is bounded: a wrong base URL or
 * wire id produces the vendor's own typed HTTP refusal at run start, never a
 * silent substitution, because the wire id is written explicitly (see
 * `wireModelIds`).
 */

/** The harnesses that can drive a BYOK gateway. Spelled locally so this module stays leaf-level (the registry imports IT). */
export type CodevalancheApiKeyGatewayHarnessId = "claude-code" | "codex"

/**
 * The protocol the vendor's compatible endpoint speaks, which is also what
 * decides WHICH harness can drive it.
 *
 *   anthropic_messages  POST <base>/v1/messages — Claude Code's native wire.
 *   openai_responses    POST <base>/responses — Codex `wire_api = "responses"`, the only wire Codex still speaks.
 */
type CodevalancheApiKeyGatewayDialect = "anthropic_messages" | "openai_responses"

export type CodevalancheApiKeyHarnessGateway = {
  /** The Codevalanche driver id, i.e. the qualified model prefix (`deepseek:…`). */
  readonly driverId: string
  readonly harnessId: CodevalancheApiKeyGatewayHarnessId
  readonly dialect: CodevalancheApiKeyGatewayDialect
  /**
   * The EXACT value handed to the harness, verbatim: `ANTHROPIC_BASE_URL` for
   * Claude Code, `base_url` in the generated `[model_providers.*]` entry for
   * Codex. No segment is appended or removed anywhere downstream, because the
   * two families disagree about where the version lives — Claude Code appends
   * `/v1/messages` to a versionless root, while an OpenAI-compatible root
   * usually already carries its own version (`.../v1`, `.../v1beta/openai`).
   * Guessing that suffix is how a run reaches `/v1/v1/chat/completions`.
   */
  readonly baseUrl: string
  /** The sidecar environment key the provider's key is loaded under. */
  readonly credentialEnvKey: string
  /** Shown in refusals; never a substitute for the harness's own label. */
  readonly vendorLabel: string
  /** The official page this row was transcribed from. */
  readonly docUrl: string
  /** The date the page above was read. */
  readonly attestedOn: string
  /**
   * Catalog model id (the part after `driver:`) → the id that travels as
   * `model` on the vendor's wire.
   *
   * A row present here is an EXPLICIT rename; anything absent travels
   * byte-for-byte. This exists because at least one vendor silently rewrites an
   * id it does not recognise (DeepSeek's Anthropic guide: "the API backend will
   * automatically map it to the `deepseek-flash` model"), and a silent vendor
   * substitution is exactly what this codebase refuses to let a user meet.
   */
  readonly wireModelIds: Readonly<Record<string, string>>
}

/**
 * Every API-key driver Settings can connect (the secret families in
 * `codevalancheDesktopSecretsClient.ts`) that has a published compatible
 * endpoint.
 *
 * `openai` and `anthropic` are deliberately ABSENT: they are not gateways.
 * Their keys drive their OWN vendor's harness natively (`openai` → Codex,
 * `anthropic` → Claude Code, both already bound in the registry with their own
 * credential routes), and adding a gateway row for them would point a harness
 * at its own vendor through a redundant indirection.
 *
 * `gemini` is absent for a DIFFERENT and less comfortable reason, recorded here
 * so nobody re-derives it. Google publishes an OpenAI-compatibility layer that
 * Codex could drive, and the owner asked for exactly that as a fallback for a
 * machine that has a Gemini key and no Gemini CLI — which is his machine today.
 * It cannot be built as a row: a dispatch id belongs to exactly ONE harness.
 * `resolveCodevalancheDesktopExternalAgentExecutionAuthority` returns the bare
 * driver id as the provider id for a cloud driver, and
 * `resolveCodevalancheHarnessForDispatch` then finds the harness by
 * scanning `dispatchProviderIds`. With `gemini` declared by both `gemini-cli`
 * and `codex`, every Gemini run would reach whichever harness the registry
 * lists first — INCLUDING runs where the user picked the other one. Two
 * harnesses for one cloud driver needs a harness-scoped dispatch id, which is a
 * router change and not this table's to make. Until then `gemini` keeps its
 * native harness, and a machine without the CLI gets the truthful
 * `harnessAvailability` reason (`absent`) the models route already publishes
 * rather than a silent empty row.
 */
export const CODEVALANCHE_API_KEY_HARNESS_GATEWAYS: readonly CodevalancheApiKeyHarnessGateway[] = [
  {
    driverId: "deepseek",
    harnessId: "claude-code",
    dialect: "anthropic_messages",
    baseUrl: "https://api.deepseek.com/anthropic",
    credentialEnvKey: "DEEPSEEK_API_KEY",
    vendorLabel: "DeepSeek",
    docUrl: "https://api-docs.deepseek.com/guides/anthropic_api",
    attestedOn: "2026-09-11",
    // The catalog now names the vendor's CURRENT ids, so the two live ones go
    // on the wire unchanged — mapped to themselves rather than omitted, so
    // that this row states the wire name for every model it can carry instead
    // of relying on pass-through for the ids that matter most.
    //
    // The legacy pair stays because `resolveDeepSeekModel` still resolves it:
    // a conversation saved before 2026-09-11 names `deepseek-chat` or
    // `deepseek-reasoner`, and both were one model in two modes — chat its
    // non-thinking mode, reasoner its thinking mode — that was never the
    // premium route, so both become `deepseek-flash` rather than one each.
    // `deepseekModelContract.ts` aliases the qualified form the same way.
    // (https://api-docs.deepseek.com/quick_start/pricing and
    // https://api-docs.deepseek.com/guides/anthropic_api, both read
    // 2026-09-11; the guide also documents that the backend maps an
    // unsupported model name to `deepseek-flash` by itself.)
    wireModelIds: {
      "deepseek-flash": "deepseek-flash",
      "deepseek-v4-pro": "deepseek-v4-pro",
      "deepseek-chat": "deepseek-flash",
      "deepseek-reasoner": "deepseek-flash",
    },
  },
  {
    driverId: "zai",
    harnessId: "claude-code",
    dialect: "anthropic_messages",
    baseUrl: "https://api.z.ai/api/anthropic",
    credentialEnvKey: "ZAI_API_KEY",
    vendorLabel: "Z.ai",
    docUrl: "https://docs.z.ai/devpack/tool/claude",
    attestedOn: "2026-09-11",
    // Pass-through. The vendor's Claude Code page recommends `glm-5.3` /
    // `glm-5.3-flash` as the current defaults, while this repo's catalog serves
    // `glm-5.2` and `glm-5-turbo`. Those are real Z.ai model names, so they go
    // on the wire unchanged: if one has been retired the vendor answers with
    // its own error, which is the honest outcome. Widening the catalog is a
    // catalog decision, not a launch-time rename.
    wireModelIds: {},
  },
  {
    driverId: "moonshot",
    harnessId: "claude-code",
    dialect: "anthropic_messages",
    baseUrl: "https://api.moonshot.ai/anthropic",
    credentialEnvKey: "MOONSHOT_API_KEY",
    vendorLabel: "Moonshot",
    docUrl: "https://platform.kimi.ai/docs/guide/claude-code-kimi",
    attestedOn: "2026-09-11",
    // The catalog's only Moonshot row is `kimi-k3`, which is the exact id the
    // vendor's Claude Code page configures (`ANTHROPIC_MODEL": "kimi-k3[1m]"`,
    // whose `[1m]` suffix selects the 1M context variant of the SAME model —
    // an opt-in the catalog does not offer, so it is not added here).
    wireModelIds: {},
  },
  {
    driverId: "grok",
    harnessId: "codex",
    dialect: "openai_responses",
    // xAI publishes ONE documented API root and it is OpenAI-compatible:
    // `https://api.x.ai/v1`. No Anthropic-compatible endpoint appears in their
    // documentation (checked 2026-09-11), so this row rides Codex over
    // `/v1/responses` — and NOT the withdrawn legacy `grok` harness, whose
    // whole offence was generating Codevalanche-owned configuration and
    // substituting providers.
    baseUrl: "https://api.x.ai/v1",
    credentialEnvKey: "XAI_API_KEY",
    vendorLabel: "xAI",
    docUrl: "https://docs.x.ai/docs/overview",
    attestedOn: "2026-09-11",
    wireModelIds: {},
  },
  {
    driverId: "meta",
    harnessId: "codex",
    dialect: "openai_responses",
    // Meta's Model API serves Muse Spark over `POST /v1/responses`, with
    // function calls and replayed reasoning items. The older Llama API root
    // (`api.llama.com/compat/v1`) only had chat completions, which Codex no
    // longer speaks, and it does not serve the Muse models the catalog names.
    baseUrl: "https://api.meta.ai/v1",
    credentialEnvKey: "META_API_KEY",
    vendorLabel: "Meta",
    docUrl: "https://dev.meta.ai/docs/protocols/responses",
    attestedOn: "2026-12-27",
    wireModelIds: {},
  },
  {
    driverId: "openrouter",
    harnessId: "codex",
    dialect: "openai_responses",
    // OpenRouter's Codex guide names this root and `env_key` authentication.
    baseUrl: "https://openrouter.ai/api/v1",
    credentialEnvKey: "OPENROUTER_API_KEY",
    vendorLabel: "OpenRouter",
    docUrl: "https://openrouter.ai/docs/cookbook/coding-agents/codex-cli",
    attestedOn: "2026-12-27",
    wireModelIds: {},
  },
]

/**
 * Q83 (lot D — D6; RAPORT-ZI-20260925.md §2): how many times Claude Code may
 * retry one request to a BYOK vendor before the run ends.
 *
 * A GLM-5.2 run on a Z.ai key showed "Harness retrying: rate_limit" for more
 * than a minute and a half, with no count and no end the person could see.
 * Claude Code's own ladder is ten retries with a backoff that grows to 32 s,
 * each wait at least what the vendor's `Retry-After` asks for (and it gives up
 * at once on a `Retry-After` over a minute) — close to three minutes before a
 * rate-limited run says anything final, and up to ten when the vendor asks for
 * long waits. Five keeps that respect for `Retry-After` and roughly halves the
 * worst case; the value travels to the child as Claude Code's own
 * `CLAUDE_CODE_MAX_RETRIES`, so every `api_retry` frame it writes counts to it
 * and the status line can say "retry 2 of 5" truthfully. Anthropic's own
 * routes keep Claude Code's default: the ladder was tuned for that API.
 */
export const CODEVALANCHE_API_KEY_GATEWAY_MAX_RETRIES = 5

/** The exact gateway row for a driver, or null when the driver has none. */
export function resolveCodevalancheApiKeyHarnessGateway(
  driverId: string,
): CodevalancheApiKeyHarnessGateway | null {
  return CODEVALANCHE_API_KEY_HARNESS_GATEWAYS.find((row) => row.driverId === driverId) ?? null
}

/** Every API-key driver one harness gateways for; consumed by the registry's bindings. */
export function listCodevalancheApiKeyGatewayDriverIdsForHarness(
  harnessId: CodevalancheApiKeyGatewayHarnessId,
): readonly string[] {
  return CODEVALANCHE_API_KEY_HARNESS_GATEWAYS
    .filter((row) => row.harnessId === harnessId)
    .map((row) => row.driverId)
}

/**
 * The id that travels as `model` on the vendor's wire, for one catalog model id.
 *
 * The input is the DRIVER-LOCAL model id (`deepseek-flash`), not the qualified
 * selection id; callers classify first. An unmapped id is returned unchanged,
 * which is the pass-through case the table documents per row.
 */
export function resolveCodevalancheApiKeyGatewayWireModelId(
  gateway: CodevalancheApiKeyHarnessGateway,
  modelId: string,
): string {
  const trimmed = (modelId || "").trim()
  if (!trimmed) return ""
  return gateway.wireModelIds[trimmed] ?? trimmed
}
