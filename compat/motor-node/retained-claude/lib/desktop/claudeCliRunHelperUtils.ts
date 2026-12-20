export function formatClaudeCliChildError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const parts = [error.message]
  const cause = error.cause
  if (cause instanceof Error && cause.message) {
    parts.push(`cause: ${cause.message}`)
  } else if (typeof cause === "string" && cause.trim()) {
    parts.push(`cause: ${cause.trim()}`)
  }
  return parts.join("; ")
}

/**
 * The typed code for "the Codevalanche local AI engine is not answering".
 *
 * Shared with the pre-run refusal in `claudeCliExternalAgentProvider.ts`, so a
 * run refused BEFORE it starts and a run whose engine died MID-RUN report the
 * same code, and a reader never has to learn two names for one condition.
 */
export const CODEVALANCHE_CLAUDE_LOCAL_ENGINE_UNAVAILABLE_CODE = "local_engine_unavailable"

/**
 * The transport shapes a dead loopback engine produces, from the client's side.
 *
 * Deliberately about the CONNECTION rather than about any one implementation:
 * whether the socket is refused, reset, half-closed or simply never opened, the
 * fact the run needs is that nothing is listening.
 */
const CLAUDE_CLI_LOCAL_ENGINE_TRANSPORT_SIGNATURES = [
  "econnrefused",
  "econnreset",
  "econnaborted",
  "enotfound",
  "epipe",
  "connection refused",
  "connection error",
  "connection closed",
  "socket hang up",
  "fetch failed",
  "network error",
  "upstream_error",
] as const

/** F3/F4: a gateway status as a status, never as the digits inside another number. */
const CLAUDE_CLI_LOCAL_ENGINE_GATEWAY_STATUS = /(?:^|\D)50[234](?:\D|$)/u

/**
 * A refusal that READS as "this credential is not good", whatever produced it.
 *
 * Q49 (0.2.7811, 25 Sep 2026): the Claude CLI ended a subscription run with
 * `Failed to authenticate: OAuth session expired and could not be refreshed`
 * (exit 0, `turn.failed` after 1.4 s). None of the phrases below matched it,
 * so the run was filed as `claude_cli_external_agent_failed` and read "ended
 * the run without explaining why". The CLI's own authentication phrasings are
 * listed now. `failed to refresh oauth token` stays OUT of this list: it is the
 * transient lock another Claude Code process holds (`claude_cli_oauth_refresh_busy`).
 */
function isClaudeCliCredentialShapedRefusal(normalized: string): boolean {
  // Audit CT-11 (26 Sep 2026): the bare tokens count only in the failure itself.
  // The stderr tail appended after it (appendExternalAgentDiagnosticTail) holds
  // anything the CLI logged -- an MCP server's own "401 Unauthorized", a tool's
  // HTTP check -- and reading them there recorded the Claude sign-in as refused
  // for a session that was fine. The CLI's own wordings count anywhere.
  const tailAt = normalized.indexOf("\n\nstderr tail:\n")
  const failure = tailAt >= 0 ? normalized.slice(0, tailAt) : normalized
  return normalized.includes("failed to authenticate")
    || normalized.includes("oauth session expired")
    || normalized.includes("oauth token has expired")
    || normalized.includes("oauth token is expired")
    || normalized.includes("authentication_error")
    || normalized.includes("not logged in")
    || normalized.includes("not authenticated")
    || normalized.includes("login required")
    || normalized.includes("authentication_failed")
    || normalized.includes("invalid authentication credentials")
    || normalized.includes("invalid api key")
    || normalized.includes("please run /login")
    || /\bapi error:?\s*401\b/u.test(normalized)
    // F3/F4: a 401 status, never the digits inside another number ("14012 tokens").
    || /(?:^|\D)401(?:\D|$)/u.test(failure)
    || failure.includes("/login")
    || failure.includes("unauthorized")
}

/**
 * #145 residual (lane Q3, 12 Oct 2026): the engine refusing a MODEL it does not
 * have. Its facade answers `404 not_found_error` "model not found: <tag>"
 * (`facade_anthropic.rs`; an unserved route is `engine_route_not_found`, not
 * this), and the CLI reports it as that API error or as its own "There's an
 * issue with the selected model (<tag>). It may not exist ...". A model the app
 * cannot resolve skips the pre-run load wait that would have refused it, so the
 * run used to end on that 404 text. Read from the failure, never the stderr tail.
 */
function isClaudeCliLocalEngineModelNotFound(normalized: string): boolean {
  const tailAt = normalized.indexOf("\n\nstderr tail:\n")
  const failure = tailAt >= 0 ? normalized.slice(0, tailAt) : normalized
  return (/(?:^|\D)404(?:\D|$)/u.test(failure) && (failure.includes("model not found") || failure.includes("model_not_found")))
    || (failure.includes("issue with the selected model") && failure.includes("may not exist"))
}

function isClaudeCliLocalEngineTransportFailure(normalized: string): boolean {
  return CLAUDE_CLI_LOCAL_ENGINE_TRANSPORT_SIGNATURES.some((signature) =>
    normalized.includes(signature))
    || CLAUDE_CLI_LOCAL_ENGINE_GATEWAY_STATUS.test(normalized)
}

/**
 * The run's verdict, from the text a failed child left behind.
 *
 * W3-F2 — nothing on the local-engine route is ever a sign-in problem.
 * Measured on the wave-3 acceptance binary: engine-control was killed while a
 * Claude Code run was streaming on it, and the run terminated with
 * `run.failed reason "claude_cli_not_signed_in"`, which sends the user to
 * check credentials for an engine that had simply stopped.
 *
 * On that route there IS no user credential to check: the per-run loopback
 * engine grant is the credential, it was verified before the child was spawned,
 * and it cannot be "signed out" mid-turn. So a refusal that reads as
 * authentication is either the engine refusing a grant its replacement never
 * issued, or the harness mislabelling a dead socket — and in both cases the
 * honest, actionable verdict is the one the pre-run check already publishes.
 *
 * The route is passed in rather than sniffed from the message, so the two arms
 * cannot be confused by wording, and the default (no route) keeps the previous
 * behavior byte for byte.
 */
export function classifyClaudeCliErrorCode(
  message: string,
  aborted: boolean,
  options: {
    readonly credentialRoute?: "subscription" | "anthropic_api_key" | "local_engine" | "local_server" | "vendor_api_gateway"
  } = {},
): string {
  const normalized = message.toLowerCase()
  // F3/F4 (lot fidelitate, 9 Oct 2026): the classes below are read from the
  // SHAPE of a failure, never from a word that happens to appear in it. "429"
  // anywhere filed a turn as rate limited ("prompt is 14290 tokens"), "not
  // found" anywhere as a CLI that could not be started (a CLI that had just
  // answered "model not found"), "aborted" anywhere as a turn the person
  // stopped. A cancellation is the run's own abort or deadline, by its marker.
  if (aborted || normalized.includes("claude_cli_aborted") || normalized.includes("claude_cli_timeout_after_")) {
    return "claude_cli_turn_cancelled_or_timed_out"
  }
  if (options.credentialRoute === "local_server" && (isClaudeCliLocalEngineTransportFailure(normalized) || isClaudeCliCredentialShapedRefusal(normalized))) {
    return "claude_cli_local_server_unavailable"
  }
  if (options.credentialRoute === "local_engine") {
    // The engine answered, about the model: "this PC does not have it", whatever else the stderr says.
    if (isClaudeCliLocalEngineModelNotFound(normalized)) return "unknown_local_model"
    if (
      isClaudeCliLocalEngineTransportFailure(normalized)
      || isClaudeCliCredentialShapedRefusal(normalized)
    ) {
      return CODEVALANCHE_CLAUDE_LOCAL_ENGINE_UNAVAILABLE_CODE
    }
  }
  // `Failed to refresh OAuth token: another Claude Code process is refreshing
  // it or exited mid-refresh. This is usually transient; retry in a minute`
  // (run_407, 2026-09-11, with a second Claude Code session on the machine).
  // Credential-shaped enough to be misread as "not signed in", which would
  // send the user to re-authenticate for a lock that clears by itself.
  if (normalized.includes("failed to refresh oauth token")) {
    return "claude_cli_oauth_refresh_busy"
  }
  if (isClaudeCliCredentialShapedRefusal(normalized)) {
    return "claude_cli_not_signed_in"
  }
  // A request the API refused with 429 says so as its status ("API Error:
  // 429", "HTTP 429", `error_status: 429`), or in the API's own words.
  if (
    normalized.includes("rate limit")
    || normalized.includes("rate_limit_error")
    || normalized.includes("too many requests")
    || /(?:api error|http|status(?:[ _]?code)?|error_status)["']?\s*[:=]?\s*429\b/u.test(normalized)
  ) {
    return "claude_cli_rate_limited"
  }
  // "Not installed" is a claim about the harness binary, so it needs the
  // message to be about spawning the harness. A bare ENOENT is not that: on
  // 2026-09-04 an `lstat` on the git runtime's temp directory (run_318) was
  // shown to the user as "check the Claude CLI is installed and on PATH" while
  // the CLI had just answered. Node's own spawn failure reads `spawn claude
  // ENOENT` (`spawn <file> <code>`), a shell's reads "command not found" / "is
  // not recognized as an internal or external command"; only those land here.
  if (
    /(?:^|[\s;:'"])spawn\s[^\n]*?\s(?:enoent|eacces|eperm|einval)\b/u.test(normalized)
    || normalized.includes("command not found")
    || normalized.includes("is not recognized as an internal or external command")
  ) {
    return "claude_cli_not_installed"
  }
  // `API Error: 400 Claude Code 2.1.247 does not support this model; version
  // 2.1.251 or newer is required` — the owner picked Fable 5.1 on 2026-09-03
  // and every turn failed under the generic code. The CLI itself names the
  // remedy; the code lets the UI point at the CLI update instead of at the model.
  if (normalized.includes("does not support this model") && normalized.includes("or newer is required")) {
    return "claude_cli_too_old_for_model"
  }
  return "claude_cli_external_agent_failed"
}

export function isClaudeCliMissingConversationSessionError(message: string): boolean {
  return /\bno conversation found with session id\b/i.test(message)
}

export function isClaudeCliSessionAlreadyInUseError(message: string): boolean {
  return /\bsession id\b.*\balready\b.*\buse\b/i.test(message)
    || /\balready\b.*\buse\b.*\bsession id\b/i.test(message)
}

export function tryParseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Every JSON object on one stdout line. A well-formed NDJSON line is one
 * object and parses directly. Claude Code has been reported to write a frame
 * (notably `rate_limit_event`) onto the same line as another frame, with no
 * newline between them (anthropics/claude-code#49640); parsing that line as a
 * whole lost BOTH frames. When the whole line does not parse, the top-level
 * `{...}` spans are cut out (string-aware brace matching) and each one that
 * parses is kept, in order. Text outside the spans is not a frame.
 */
export function parseJsonObjectsInLine(line: string): Record<string, unknown>[] {
  const whole = tryParseJsonObject(line)
  if (whole) return [whole]
  const objects: Record<string, unknown>[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === "\"") inString = false
      continue
    }
    if (char === "\"") {
      if (depth > 0) inString = true
    } else if (char === "{") {
      if (depth === 0) start = index
      depth += 1
    } else if (char === "}" && depth > 0) {
      depth -= 1
      if (depth === 0 && start >= 0) {
        const parsed = tryParseJsonObject(line.slice(start, index + 1))
        if (parsed) objects.push(parsed)
        start = -1
      }
    }
  }
  return objects
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
