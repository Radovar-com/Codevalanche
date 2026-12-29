import type { PermissionProfile } from "../generated/contracts/agent-message/run-notices.ts"
import { listSelectableCodevalancheHarnessesForDriver } from "./codevalancheHarnessRegistry.ts"
import { classifyCodevalancheModelSelection } from "./codevalancheProviderContracts.ts"
import { CODEVALANCHE_ZCODE_NATIVE_MODES } from "./providers/zcodeNativeModeContract.ts"

/**
 * WHOSE PERMISSION VOCABULARY IS THIS? (W4-F4)
 *
 * A permission mode is a property of the HARNESS — the process that will be
 * asked to run the turn — not of the model it will call. `acceptEdits` and
 * `plan` are things the Claude Code CLI understands; `:workspace` and
 * `:danger-full-access` are things the Codex CLI understands. Which weights
 * answer the request changes neither list.
 *
 * The permissions route used to decide otherwise: it required the model's
 * DRIVER to be `anthropic-cli` or `codex`, so a Codevalanche-served local
 * model (driver `creator-local`) answered `providerSupported: false,
 * profiles: []` in 10.5 ms on the wave-4 acceptance binary, whichever harness
 * was about to execute it. The composer then fell back to its read-only
 * "declared" presentation and resolved no mode at all, so the five Claude modes
 * that same acceptance verified could not be offered on exactly the runs the
 * build had just made work.
 *
 * This is the one place that answers the question, and it answers it from the
 * registry's own declaration of which harnesses may execute a driver — the
 * same list the picker offers and the execution authority ratifies. So it can
 * only ever admit a pairing the product would go on to RUN: a cloud Claude
 * model asked for through Codex, or the reverse, is refused here exactly as it
 * is refused there.
 *
 * Returns the harness whose catalogue should be discovered, or null when the
 * pairing is not one this build executes or the harness has no catalogue of its
 * own to publish.
 */
export function resolveCodevalancheNativePermissionCatalogHarness(input: {
  readonly selectedModelId: string
  readonly harnessId: string
}): CodevalancheNativePermissionHarnessId | null {
  if (!isCodevalancheNativePermissionHarnessId(input.harnessId)) return null
  const selection = classifyCodevalancheModelSelection((input.selectedModelId || "").trim())
  if (selection.kind !== "qualified") return null
  return listSelectableCodevalancheHarnessesForDriver(selection.driverId).includes(input.harnessId)
    ? input.harnessId
    : null
}

/**
 * The harnesses with permission modes of their own (owner, 11 Oct 2026: "Claude
 * Code, Codex, Antigravity or ANY other harness we import"). Gemini CLI's are the
 * choices its own `--approval-mode` declares.
 */
export const CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS = ["claude-code", "codex", "zcode", "gemini-cli"] as const
export type CodevalancheNativePermissionHarnessId = (typeof CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS)[number]

export function isCodevalancheNativePermissionHarnessId(value: unknown): value is CodevalancheNativePermissionHarnessId {
  return (CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS as readonly unknown[]).includes(value)
}

/** Exact opaque permission selection declared by the selected native runtime. */
export type CodevalancheNativePermission =
  | { contractId:"zcode"; value:string; native:{mode:string} }
  | { contractId: "gemini-cli"; value: string; native: { approvalMode: string } }
  | {
    contractId: "codex"
    value: string
    native: { permissions: string }
  }
  | {
    contractId: "claude-code"
    value: string
    native: { permissionMode: string }
  }

/** One mode as the engine lists it. */
export type CodevalancheNativePermissionProfile = PermissionProfile

export type CodevalancheNativePermissionCatalog = {
  harnessId: string
  providerSupported: boolean
  profiles: readonly CodevalancheNativePermissionProfile[]
}

export type CodevalancheNativePermissionOption = {
  value: CodevalancheNativePermission["value"]
  label: string
  description: string
  permission: CodevalancheNativePermission
}

// #99 (owner, 11 Oct 2026): the deprecated empty option table and its "default"
// are gone with the onboarding Ask / Plan / Full access choice that read them.
// Native options are discovered from the selected runtime; the harness's own
// default is "Harness default" below.

/**
 * #54 (owner, 11 Oct 2026): THE HARNESS'S OWN SETTING WINS.
 *
 * Until nothing is picked in the composer, a Claude Code, Codex or ZCode run
 * carries no permission of Codevalanche's: no `--permission-mode` for Claude
 * Code, no `permissions` / approval override for Codex, no `mode` for ZCode
 * (owner: the rule holds for EVERY harness with a mode of its own). The CLI then
 * applies what its own configuration says (Claude's `defaultMode`, Codex's
 * `approval_policy`, ZCode's own session mode), exactly as it does in a terminal.
 *
 * "Nothing picked" still travels as a selection, under this reserved id, so
 * every door that demands an explicit choice (admission, the prompt queue,
 * automations, interrupted-run recovery) keeps demanding one and stores it
 * unchanged, and the run's workspace observation binds to it as to any mode.
 * It is NOT a native mode and never reaches a CLI: the launch doors turn it
 * back into "no permission" (Codex run admission with
 * `resolveCodevalancheNativePermissionForLaunch`; Claude Code's argv and its
 * parked child's `set_permission_mode`, and ZCode's `session/create` /
 * `session/setMode`, with `readCodevalancheNativePermissionLaunchValue`; Gemini
 * CLI's `--approval-mode` the same way). The id cannot collide with a Claude
 * Code mode (a bare word), a Codex built-in profile (`:name`), a ZCode mode (one
 * of its five bare words) or a Gemini CLI choice (no ":").
 */
// The queue schema reads this id and isCodevalancheGeminiApprovalModeId from codevalancheNativePermissionContract.ts;
// tests/shared/native-permission-contract-sync.test.mts keeps both copies identical.
export const CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID = "codevalanche:harness-default"

/** The harnesses whose launch can leave the permission entirely to the CLI's own configuration. */
export function supportsCodevalancheNativePermissionHarnessDefault(
  harnessId: string | null | undefined,
): harnessId is CodevalancheNativePermissionHarnessId {
  // #54 (owner, 11 Oct 2026): every harness with a mode of its own; ZCode's run
  // start sends `mode`, Gemini CLI's argv `--approval-mode`, only when one is picked.
  return isCodevalancheNativePermissionHarnessId(harnessId)
}

function isCodevalancheNativePermissionHarnessDefault(value: unknown): boolean {
  return isRecord(value) && value.value === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
}

/** #54: what a launch door hands its CLI — the harness-default selection becomes no permission at all. */
export function resolveCodevalancheNativePermissionForLaunch<T extends CodevalancheNativePermission>(
  permission: T | null,
): T | null {
  return permission && !isCodevalancheNativePermissionHarnessDefault(permission) ? permission : null
}

/** #54: the same rule for a native mode value already taken out of its selection. */
export function readCodevalancheNativePermissionLaunchValue(value: string | null | undefined): string | null {
  return value && value !== CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID ? value : null
}

export function normalizeCodevalancheNativePermission(
  value: unknown,
  expectedHarnessId?: string | null,
): CodevalancheNativePermission | null {
  if (!isRecord(value) || typeof value.contractId !== "string" || typeof value.value !== "string") return null
  if (expectedHarnessId && expectedHarnessId !== value.contractId) return null
  if (!isNativePermissionId(value.value) || !isRecord(value.native)) return null
  if (value.contractId === "zcode" && value.native.mode === value.value && (CODEVALANCHE_ZCODE_NATIVE_MODES.includes(value.value as never) || value.value === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)) return {contractId:"zcode",value:value.value,native:{mode:value.value}} // #54: or nothing of ours
  if (value.contractId === "gemini-cli" && value.native.approvalMode === value.value
    && (isCodevalancheGeminiApprovalModeId(value.value) || value.value === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)) {
    return { contractId: "gemini-cli", value: value.value, native: { approvalMode: value.value } }
  }
  if (value.contractId === "codex" && value.native.permissions === value.value) {
    return {
      contractId: "codex",
      value: value.value,
      native: { permissions: value.value },
    }
  }
  if (value.contractId === "claude-code" && value.native.permissionMode === value.value) {
    return {
      contractId: "claude-code",
      value: value.value,
      native: { permissionMode: value.value },
    }
  }
  return null
}

/**
 * Shared by server admission and the composer; other harnesses have no such contract.
 * Gemini CLI has modes but needs no selection (owner, 11 Oct 2026): a run
 * without one (a stored automation, a queued prompt, no catalogue yet) launches
 * exactly as before, on Gemini's own setting.
 */
export function requiresCodevalancheNativePermissionSelection(harnessId: string | null | undefined): boolean {
  return harnessId === "codex" || harnessId === "claude-code" || harnessId === "zcode"
}

export function hasCodevalancheNativePermissionSelection(
  harnessId: string | null | undefined,
  value: unknown,
): boolean {
  return !requiresCodevalancheNativePermissionSelection(harnessId)
    || normalizeCodevalancheNativePermission(value, harnessId) !== null
}

/** "Nothing picked", for a harness that demands a selection; needs no catalog, never reaches the CLI as a mode. */
export function createCodevalancheHarnessDefaultNativePermission(harnessId: string | null | undefined): CodevalancheNativePermission | null {
  const id = CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
  if (harnessId === "codex") return { contractId: "codex", value: id, native: { permissions: id } }
  if (harnessId === "claude-code") return { contractId: "claude-code", value: id, native: { permissionMode: id } }
  if (harnessId === "zcode") return { contractId: "zcode", value: id, native: { mode: id } }
  return null
}

export function createCodevalancheNativePermissionFromCatalog(input: {
  catalog: CodevalancheNativePermissionCatalog | null | undefined
  harnessId: string | null | undefined
  profileId: string
}): CodevalancheNativePermission | null {
  if (!isCodevalancheNativePermissionHarnessId(input.harnessId)
    || input.catalog?.harnessId !== input.harnessId
    || !input.catalog.providerSupported) return null
  // #54: offered beside a catalogue the CLI answered with, never as a profile of it.
  if (input.profileId === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID) {
    if (!supportsCodevalancheNativePermissionHarnessDefault(input.harnessId)
      || !input.catalog.profiles.some((profile) => profile.allowed)) return null
    const id = CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
    if (input.harnessId === "zcode") return { contractId: "zcode", value: id, native: { mode: id } }
    if (input.harnessId === "gemini-cli") return { contractId: "gemini-cli", value: id, native: { approvalMode: id } }
    return input.harnessId === "codex"
      ? { contractId: "codex", value: id, native: { permissions: id } }
      : { contractId: "claude-code", value: id, native: { permissionMode: id } }
  }
  const match = input.catalog.profiles.find((profile) => profile.id === input.profileId && profile.allowed)
  if (!match) return null
  if(input.harnessId==="zcode") return normalizeCodevalancheNativePermission({contractId:"zcode",value:match.id,native:{mode:match.id}},"zcode")
  if (input.harnessId === "gemini-cli") {
    return normalizeCodevalancheNativePermission({ contractId: "gemini-cli", value: match.id, native: { approvalMode: match.id } }, "gemini-cli")
  }
  return input.harnessId === "codex"
    ? { contractId: "codex", value: match.id, native: { permissions: match.id } }
    : { contractId: "claude-code", value: match.id, native: { permissionMode: match.id } }
}

export function revalidateCodevalancheNativePermission(input: {
  catalog: CodevalancheNativePermissionCatalog | null | undefined
  harnessId: string | null | undefined
  value: unknown
}): CodevalancheNativePermission | null {
  const normalized = normalizeCodevalancheNativePermission(input.value, input.harnessId)
  return normalized
    ? createCodevalancheNativePermissionFromCatalog({
      catalog: input.catalog,
      harnessId: input.harnessId,
      profileId: normalized.value,
    })
    : null
}

/**
 * A value Gemini CLI's argv carries as `--approval-mode <value>` and reads back
 * as exactly that value: the shape of its own choices (`default`, `auto_edit`,
 * …), never one that could be taken for a flag.
 */
function isCodevalancheGeminiApprovalModeId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value)
}

function isNativePermissionId(value: string): boolean {
  return value.length > 0 && value.length <= 256 && value === value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
