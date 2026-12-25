/**
 * WHAT THE COMPOSER OFFERS AS A PERMISSION MODE, AND WHICH ONE IS PRESELECTED.
 *
 * Two decisions live here and nowhere else.
 *
 * 1. PRESENTATION. Every mode the composer can show has a localized name and a
 *    one-sentence subtitle that describes the CONSEQUENCE of picking it. A raw
 *    runtime id (`:danger-full-access`, `bypassPermissions`, `dontAsk`) is
 *    never presented as copy — it survives only as the value sent to the
 *    runtime and, for a harness-defined custom profile, as the only name that
 *    profile has.
 *
 * 2. PRESELECTION. A composer opens on the mode resolved in this order:
 *
 *      conversation's own remembered mode
 *        → the workspace's last used mode for that harness
 *        → the app-wide last used mode for that harness
 *        → the harness's own setting
 *
 *    #54 (owner, 11 Oct 2026): for Claude Code, Codex, ZCode and Gemini CLI the
 *    last step passes NO permission and the CLI applies its own configured one
 *    (Claude's `defaultMode`, Codex's config, ZCode's own session mode, Gemini's
 *    `general.defaultApprovalMode`). It travels as the
 *    internal "nothing picked" selection (`CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID`).
 *    Owner, 11 Oct 2026 (replacing #54's "Harness default" row): that selection
 *    is never a row, a label or a chip. The menu lists the harness's own modes
 *    only, and with nothing picked it shows the one the harness reports it
 *    starts in (`codevalancheStudioNativePermissionModel.ts`).
 *
 *    N4 / B19 (owner, 15 Oct 2026): an UNRESTRICTED mode (`tone: "warning"`:
 *    Codex Full access, Claude Code bypassPermissions / dontAsk, Gemini yolo)
 *    is never carried over by the workspace or app-wide steps. It stays only
 *    in the conversation where it was explicitly picked (the conversation step,
 *    or a pick made in this session for that conversation); every other
 *    project or conversation falls through to the next remembered SAFE mode or
 *    to the harness's own setting. A CLI whose own configuration is itself
 *    unrestricted still shows orange on the chip before Send, because the
 *    chip names the mode the harness reports (`codevalancheStudioNativePermissionModel.ts`).
 *
 *    The entry point decides how much of that chain is consulted:
 *      `project`           — all four steps (a saved conversation, or a new one
 *                            inside an existing project, which therefore
 *                            inherits the project's last mode).
 *      `new-project`       — a brand-new project has no per-project history, so
 *                            the workspace step is skipped and the app-wide
 *                            last used mode carries over.
 *      `projectless-task`  — a task with no project starts from the harness's
 *                            own default; nothing is carried over.
 *
 * NOTHING HERE CHANGES WHAT A MODE DOES. The native permission the run receives
 * is still the exact object the runtime named (`codevalancheNativePermission.ts`).
 * This module only decides what is offered, how it reads, and which row opens
 * selected.
 */

import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
// Relative on purpose: Node tests load this module without the app's `@/` alias.
import {
  CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID,
  supportsCodevalancheNativePermissionHarnessDefault,
} from "../../../lib/ai/codevalancheNativePermission.ts"

export type CodevalancheStudioNativePermissionIcon =
  | "ask" | "approve" | "full" | "native"
  | "manual" | "edits" | "auto" | "dont-ask" | "plan" | "bypass" | "read-only"
  | "error" | "loading"

/** `warning` is the orange treatment reserved for unrestricted modes. */
export type CodevalancheStudioPermissionModeTone = "neutral" | "warning"

export type CodevalancheStudioPermissionModePresentation = {
  readonly labelKey: CodevalancheStudioLocaleKey
  readonly descriptionKey: CodevalancheStudioLocaleKey
  readonly icon: CodevalancheStudioNativePermissionIcon
  readonly tone: CodevalancheStudioPermissionModeTone
}

const CLAUDE_MANUAL: CodevalancheStudioPermissionModePresentation = {
  labelKey: "studio.permission.claude.manual.label",
  descriptionKey: "studio.permission.claude.manual.description",
  icon: "manual",
  tone: "neutral",
}

const CLAUDE_BYPASS: CodevalancheStudioPermissionModePresentation = {
  labelKey: "studio.permission.claude.bypass.label",
  descriptionKey: "studio.permission.claude.fullAccess.description",
  icon: "bypass",
  tone: "warning",
}

/**
 * Q80 (lot D, D4): ChatGPT's subtitle for this row, "Always ask to edit
 * external files and use the internet", describes the Codex app's WORKSPACE
 * variant of "Ask for approval". This row is the READ-ONLY profile, which
 * Codevalanche now runs with approvals on (`on-request`, the person reviews):
 * it asks before ANY file change in the project too. The subtitle says so, in
 * the sentence the declared "Ask for approval" mode already uses.
 */
const CODEX_ASK: CodevalancheStudioPermissionModePresentation = {
  labelKey: "studio.permission.codex.askApproval.label",
  descriptionKey: "studio.permission.generic.askApproval.description",
  icon: "ask",
  tone: "neutral",
}

const CODEX_APPROVE: CodevalancheStudioPermissionModePresentation = {
  labelKey: "studio.permission.codex.workspaceWrite.label",
  descriptionKey: "studio.permission.codex.workspaceWrite.description",
  icon: "approve",
  tone: "neutral",
}

/**
 * #102 (owner, 11 Oct 2026): the older `never:workspace-write` id is approvals
 * `never` + the workspace-write sandbox. It never asks anything, so it is not
 * "Approve for me" (which asks Codex's reviewer about unsafe actions); its row
 * says what the native mode does.
 */
const CODEX_WORKSPACE_NEVER_ASK: CodevalancheStudioPermissionModePresentation = {
  labelKey: "studio.permission.codex.workspaceNeverAsk.label",
  descriptionKey: "studio.permission.codex.workspaceNeverAsk.description",
  icon: "edits",
  tone: "neutral",
}

const CODEX_FULL: CodevalancheStudioPermissionModePresentation = {
  labelKey: "studio.permission.fullAccess.label",
  descriptionKey: "studio.permission.codex.fullAccess.description",
  icon: "full",
  tone: "warning",
}

const CODEX_READ_ONLY: CodevalancheStudioPermissionModePresentation = {
  labelKey: "studio.permission.codex.readOnly.label",
  descriptionKey: "studio.permission.codex.readOnly.description",
  icon: "read-only",
  tone: "neutral",
}

/**
 * Keyed `${harnessId}:${profileId}`. Both the current Codex profile ids
 * (`:read-only`, `:workspace`, `:danger-full-access`) and the older tuple ids
 * the CLI used to advertise are mapped, so a machine on either build reads the
 * same words.
 */
const PERMISSION_MODE_PRESENTATION: Readonly<Record<string, CodevalancheStudioPermissionModePresentation>> = {
  "claude-code:auto": {
    labelKey: "studio.permission.claude.auto.label",
    descriptionKey: "studio.permission.claude.auto.description",
    icon: "auto",
    tone: "neutral",
  },
  "claude-code:manual": CLAUDE_MANUAL,
  // The same mode under the name an older Claude Code lists it by.
  "claude-code:default": CLAUDE_MANUAL,
  "claude-code:acceptEdits": {
    labelKey: "studio.permission.claude.acceptEdits.label",
    descriptionKey: "studio.permission.claude.acceptEdits.description",
    icon: "edits",
    tone: "neutral",
  },
  "claude-code:plan": {
    labelKey: "studio.permission.claude.plan.label",
    descriptionKey: "studio.permission.claude.plan.description",
    icon: "plan",
    tone: "neutral",
  },
  "claude-code:bypassPermissions": CLAUDE_BYPASS,
  // Never listed, always readable: a conversation stored before this mode was
  // withdrawn from the menu still opens on it, and the trigger says its name
  // instead of echoing the raw id.
  "claude-code:dontAsk": {
    labelKey: "studio.permission.claude.dontAsk.label",
    descriptionKey: "studio.permission.claude.dontAsk.description",
    icon: "dont-ask",
    tone: "warning",
  },
  "codex::read-only": CODEX_ASK,
  "codex:on-request:read-only": CODEX_ASK,
  "codex::workspace": CODEX_APPROVE,
  "codex:never:workspace-write": CODEX_WORKSPACE_NEVER_ASK,
  "codex::danger-full-access": CODEX_FULL,
  "codex:never:danger-full-access": CODEX_FULL,
  "codex:never:read-only": CODEX_READ_ONLY,
  // Owner, 11 Oct 2026: Gemini CLI's `--approval-mode` choices, under the names
  // and descriptions its own mode list gives them (0.63.0 `buildAvailableModes`).
  "gemini-cli:default": {
    labelKey: "studio.permission.gemini.default.label",
    descriptionKey: "studio.permission.gemini.default.description",
    icon: "manual",
    tone: "neutral",
  },
  "gemini-cli:auto_edit": {
    labelKey: "studio.permission.gemini.autoEdit.label",
    descriptionKey: "studio.permission.gemini.autoEdit.description",
    icon: "edits",
    tone: "neutral",
  },
  "gemini-cli:yolo": {
    labelKey: "studio.permission.gemini.yolo.label",
    descriptionKey: "studio.permission.gemini.yolo.description",
    icon: "bypass",
    tone: "warning",
  },
  "gemini-cli:plan": {
    labelKey: "studio.permission.gemini.plan.label",
    descriptionKey: "studio.permission.gemini.plan.description",
    icon: "plan",
    tone: "neutral",
  },
}

// Owner, 11 Oct 2026: a harness that publishes no permission modes of its own
// (DeepSeek Harness, Grok) gets no permission control at all — the read-only
// "Ask for approval" it used to show was a name of Codevalanche's.

/** Claude Code's picker order, mirrored exactly. */
export const CODEVALANCHE_CLAUDE_PERMISSION_MODE_ORDER = [
  "auto",
  "manual",
  "acceptEdits",
  "plan",
  "bypassPermissions",
] as const

/**
 * Parseable and accepted, never listed. `dontAsk` is a real Claude Code mode
 * and a stored conversation may already carry it; offering it is the part that
 * stops.
 */
export const CODEVALANCHE_HIDDEN_PERMISSION_MODE_IDS: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["dontAsk"],
}

/**
 * #54: a harness that can run on its own setting gets the internal "nothing
 * picked" selection once the CLI has advertised any mode at all (a catalogue it
 * answered with). It is never part of what the CLI advertises, and never listed.
 */
function offersHarnessDefault(harnessId: string | null | undefined, advertisedModeIds: readonly string[]): boolean {
  return supportsCodevalancheNativePermissionHarnessDefault(harnessId)
    && advertisedModeIds.some((id) => id !== CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)
}

/**
 * Exactly the harness's own modes (owner, 11 Oct 2026): Codex, ZCode and Gemini
 * CLI in the order they advertise, Claude Code's in its own picker order.
 * Nothing of Codevalanche's is added.
 */
export function listCodevalancheStudioPermissionModeIds(input: {
  readonly harnessId: string | null | undefined
  readonly advertisedModeIds: readonly string[]
}): readonly string[] {
  const hidden = new Set(CODEVALANCHE_HIDDEN_PERMISSION_MODE_IDS[input.harnessId || ""] ?? [])
  const advertised = input.advertisedModeIds.filter((id) => !hidden.has(id) && id !== CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)
  if (input.harnessId !== "claude-code") return advertised
  const advertisedSet = new Set(advertised)
  const askId = !advertisedSet.has("manual") && advertisedSet.has("default") ? "default" : "manual"
  const ordered = CODEVALANCHE_CLAUDE_PERMISSION_MODE_ORDER.map((id) => id === "manual" ? askId : id).filter((id) => advertisedSet.has(id))
  const orderedSet = new Set<string>(ordered)
  // A mode Claude Code adds later still appears — after the five it names —
  // rather than vanishing because this table has not been updated yet.
  return [...ordered, ...advertised.filter((id) => !orderedSet.has(id))]
}

/**
 * What a composer resolves with nothing picked. #54 (owner, 11 Oct 2026):
 * Claude Code, Codex, ZCode and Gemini CLI = the internal "nothing picked" selection (their
 * own configured setting applies; it used to be Auto / Approve for me / ZCode's
 * first mode, chosen here). The picker shows it as the mode the harness reports.
 * Anything else: the first listed mode.
 */
export function resolveCodevalancheStudioHarnessDefaultPermissionModeId(input: {
  readonly harnessId: string | null | undefined
  readonly listedModeIds: readonly string[]
}): string | null {
  if (offersHarnessDefault(input.harnessId, input.listedModeIds)) return CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
  return input.listedModeIds[0] ?? null
}

/**
 * N4 / B19: whether a mode is one of the unrestricted (`tone: "warning"`)
 * modes that may never be inherited from the workspace or the app.
 */
export function isCodevalancheStudioUnrestrictedPermissionMode(input: {
  readonly harnessId: string | null | undefined
  readonly modeId: string | null | undefined
}): boolean {
  if (!input.modeId) return false
  return describeCodevalancheStudioPermissionModePresentation({ harnessId: input.harnessId, modeId: input.modeId })?.tone === "warning"
}

/**
 * How much each mode lets through without the person, least first: 0 and 1 are
 * the modes at least as strict as asking. A mode not here (a custom profile, a
 * mode added later) cannot be compared.
 */
const PERMISSION_MODE_WIDTH: Readonly<Record<string, number>> = {
  "claude-code:plan": 0, "claude-code:default": 1, "claude-code:manual": 1, "claude-code:acceptEdits": 2,
  "claude-code:auto": 3, "claude-code:dontAsk": 4, "claude-code:bypassPermissions": 4,
  "codex:never:read-only": 0, "codex::read-only": 1, "codex:on-request:read-only": 1, "codex::workspace": 2,
  "codex:never:workspace-write": 3, "codex:never:danger-full-access": 4, "codex::danger-full-access": 4,
  "gemini-cli:plan": 0, "gemini-cli:default": 1, "gemini-cli:auto_edit": 2, "gemini-cli:yolo": 4,
  "zcode:plan": 0,
}

/** The mode in which a CLI asks, under the name every version of it takes (the phone's `safe_mode`). */
const PERMISSION_ASKING_MODE: Readonly<Record<string, string>> = {
  "claude-code": "default", codex: ":read-only", "gemini-cli": "default",
}

/**
 * What may be sent for a remembered mode while the CLI's own list is unread: a
 * mode at least as strict as asking as it is; a wider one only up to the CLI's
 * own setting, or its asking mode when that setting is not known.
 */
function confineUnreadPermissionMode(harnessId: string, modeId: string, harnessModeId: string | null): string {
  const width = (id: string | null): number | undefined => id ? PERMISSION_MODE_WIDTH[`${harnessId}:${id}`] : undefined
  const remembered = width(modeId)
  if (modeId === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID || (remembered !== undefined && remembered <= 1)) return modeId
  const asking = PERMISSION_ASKING_MODE[harnessId]
  if (!asking) return CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
  const own = width(harnessModeId)
  if (!harnessModeId || own === undefined) return asking
  if (own <= 1) return harnessModeId
  if (remembered === undefined) return asking
  return own <= remembered ? harnessModeId : modeId
}

export type CodevalancheStudioPermissionModeEntryPoint =
  /** A saved conversation, or a new conversation inside an existing project. */
  | "project"
  /** A project created moments ago: it has no per-project history to inherit. */
  | "new-project"
  /** A task with no project: it starts from the harness's own default. */
  | "projectless-task"

export type CodevalancheStudioPermissionModeSource =
  | "conversation"
  | "workspace"
  | "app"
  | "harness-default"

export function resolveCodevalancheStudioPermissionModeSelection(input: {
  readonly harnessId: string | null | undefined
  /** Every mode the runtime advertises, including the ones never listed. */
  readonly advertisedModeIds: readonly string[]
  readonly entryPoint: CodevalancheStudioPermissionModeEntryPoint
  readonly conversationModeId?: string | null
  readonly workspaceModeId?: string | null
  readonly appModeId?: string | null
  /** Set while the CLI's modes are unread: nothing is advertised, and the remembered mode is confined. */
  readonly unread?: { readonly harnessModeId: string | null }
}): { readonly modeId: string | null; readonly source: CodevalancheStudioPermissionModeSource } {
  const advertised = new Set(input.advertisedModeIds)
  const listed = listCodevalancheStudioPermissionModeIds({
    harnessId: input.harnessId,
    advertisedModeIds: input.advertisedModeIds,
  })
  const candidates: readonly { readonly modeId: string | null | undefined; readonly source: CodevalancheStudioPermissionModeSource }[] =
    input.entryPoint === "projectless-task"
      ? [{ modeId: input.conversationModeId, source: "conversation" }]
      : input.entryPoint === "new-project"
        ? [
          { modeId: input.conversationModeId, source: "conversation" },
          { modeId: input.appModeId, source: "app" },
        ]
        : [
          { modeId: input.conversationModeId, source: "conversation" },
          { modeId: input.workspaceModeId, source: "workspace" },
          { modeId: input.appModeId, source: "app" },
        ]
  // #54: a remembered "nothing picked" (stored by an older build's "Harness default" row) is honoured too.
  if (offersHarnessDefault(input.harnessId, input.advertisedModeIds)) advertised.add(CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)
  for (const candidate of candidates) {
    // A remembered mode is honoured even when it is no longer LISTED, which is
    // what keeps a stored `dontAsk` working without putting it back on the menu.
    if (candidate.modeId && (input.unread || advertised.has(candidate.modeId))) {
      // N4 / B19: an unrestricted mode is never inherited from the workspace
      // or the app; only the conversation that picked it keeps it.
      if (candidate.source !== "conversation"
        && isCodevalancheStudioUnrestrictedPermissionMode({ harnessId: input.harnessId, modeId: candidate.modeId })) continue
      if (input.unread) return { modeId: confineUnreadPermissionMode(input.harnessId ?? "", candidate.modeId, input.unread.harnessModeId), source: candidate.source }
      return { modeId: candidate.modeId, source: candidate.source }
    }
  }
  return {
    modeId: resolveCodevalancheStudioHarnessDefaultPermissionModeId({ harnessId: input.harnessId, listedModeIds: listed }),
    source: "harness-default",
  }
}

export function describeCodevalancheStudioPermissionModePresentation(input: {
  readonly harnessId: string | null | undefined
  readonly modeId: string
}): CodevalancheStudioPermissionModePresentation | null {
  return PERMISSION_MODE_PRESENTATION[`${input.harnessId || ""}:${input.modeId}`] ?? null
}
