import { getEnvironment } from '../../../lib/config/environment.ts'
import fs from "node:fs/promises"
import { readFile } from "node:fs/promises"
import { z } from "zod"

import {
  CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS,
  CODEVALANCHE_DESKTOP_GIT_MERGE_METHODS,
  createDefaultCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopGitBranchPrefix,
  type CodevalancheDesktopGitSettings,
} from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import { readCodevalancheDesktopGitSettings } from "./codevalancheDesktopWorkbenchPreferences.mts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"

/**
 * Per-workspace Git settings overrides.
 *
 * The app-wide values live in the Desktop settings authority (`settings.git`).
 * A workspace may override any SUBSET of them; the file below stores only the
 * keys the user actually overrode, so a later change to the app-wide default
 * reaches every workspace that never said otherwise. `null` in a write means
 * "clear this override".
 *
 * Every workflow that needs a Git preference reads the EFFECTIVE value from
 * `resolveCodevalancheWorkspaceGitSettings` and never the file or the settings
 * authority directly — the merge happens in exactly one place.
 */

const WORKSPACE_GIT_SETTINGS_FILENAME = "git-settings.json"

const InstructionsSchema = z.string().max(CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS)

const CodevalancheWorkspaceGitSettingsOverridesSchema = z.object({
  branchPrefix: z.string().max(64).optional(),
  pullRequestMergeMethod: z.enum(CODEVALANCHE_DESKTOP_GIT_MERGE_METHODS as [string, ...string[]]).optional(),
  forcePushWithLease: z.boolean().optional(),
  createDraftPullRequests: z.boolean().optional(),
  watchAndFixPullRequests: z.boolean().optional(),
  autoMergeWhenReady: z.boolean().optional(),
  watchInstructions: InstructionsSchema.optional(),
  commitInstructions: InstructionsSchema.optional(),
  pullRequestInstructions: InstructionsSchema.optional(),
}).strict()

export type CodevalancheWorkspaceGitSettingsOverrides = Partial<CodevalancheDesktopGitSettings>

const WorkspaceGitSettingsDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: z.string().min(1),
  overrides: CodevalancheWorkspaceGitSettingsOverridesSchema,
  updatedAt: z.string().datetime(),
})

const CODEVALANCHE_WORKSPACE_GIT_SETTINGS_KEYS = [
  "branchPrefix",
  "pullRequestMergeMethod",
  "forcePushWithLease",
  "createDraftPullRequests",
  "watchAndFixPullRequests",
  "autoMergeWhenReady",
  "watchInstructions",
  "commitInstructions",
  "pullRequestInstructions",
] as const satisfies readonly (keyof CodevalancheDesktopGitSettings)[]

type CodevalancheWorkspaceGitSettingsKey = (typeof CODEVALANCHE_WORKSPACE_GIT_SETTINGS_KEYS)[number]

/**
 * Keys a workspace file may still carry from an older build. They are dropped
 * on read — never a reason to refuse the file: the strict document schema
 * would otherwise throw away every override the workspace has because of one
 * retired key. R2-8: "reviewDelivery" was read by nothing and is gone.
 */
const CODEVALANCHE_WORKSPACE_GIT_SETTINGS_RETIRED_KEYS = ["reviewDelivery"] as const

export type CodevalancheWorkspaceGitSettingsResolution = {
  /** What every workflow reads: defaults, then app-wide, then this workspace. */
  readonly effective: CodevalancheDesktopGitSettings
  /** The app-wide layer (already normalized). */
  readonly app: CodevalancheDesktopGitSettings
  /** Only the keys this workspace overrides. */
  readonly overrides: CodevalancheWorkspaceGitSettingsOverrides
  /** Which layer answered each key; a UI shows "overridden here" from this. */
  readonly sources: Readonly<Record<CodevalancheWorkspaceGitSettingsKey, "workspace" | "app">>
}

function getWorkspaceGitSettingsPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, WORKSPACE_GIT_SETTINGS_FILENAME)
}

/**
 * Normalizes one override patch. Unknown keys are refused by the schema; a
 * `null` value clears the override; every accepted value goes through the same
 * normalization the app-wide layer uses, so a workspace cannot store a branch
 * prefix Git would refuse.
 */
export function normalizeCodevalancheWorkspaceGitSettingsOverrides(
  input: unknown,
): CodevalancheWorkspaceGitSettingsOverrides {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {}
  const raw = input as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const key of CODEVALANCHE_WORKSPACE_GIT_SETTINGS_KEYS) {
    const value = raw[key]
    if (value === undefined || value === null) continue
    if (key === "branchPrefix") {
      if (typeof value !== "string") continue
      next[key] = normalizeCodevalancheDesktopGitBranchPrefix(value)
      continue
    }
    if (key === "pullRequestMergeMethod") {
      if (CODEVALANCHE_DESKTOP_GIT_MERGE_METHODS.includes(value as never)) next[key] = value
      continue
    }
    if (
      key === "forcePushWithLease"
      || key === "createDraftPullRequests"
      || key === "watchAndFixPullRequests"
      || key === "autoMergeWhenReady"
    ) {
      if (typeof value === "boolean") next[key] = value
      continue
    }
    if (typeof value === "string") {
      next[key] = value.replace(/\0/g, "").slice(0, CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS)
    }
  }
  return CodevalancheWorkspaceGitSettingsOverridesSchema.parse(next) as CodevalancheWorkspaceGitSettingsOverrides
}

async function readCodevalancheWorkspaceGitSettingsOverrides(
  workspace: { readonly id: string; readonly rootDir: string },
): Promise<CodevalancheWorkspaceGitSettingsOverrides> {
  const settingsPath = getWorkspaceGitSettingsPath(workspace.rootDir)
  try {
    const parsed = JSON.parse(await fs.readFile(/*turbopackIgnore: true*/ settingsPath, "utf8")) as unknown
    const overrides = (parsed as { overrides?: unknown } | null)?.overrides
    if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
      for (const retired of CODEVALANCHE_WORKSPACE_GIT_SETTINGS_RETIRED_KEYS) delete (overrides as Record<string, unknown>)[retired]
    }
    const document = WorkspaceGitSettingsDocumentSchema.parse(parsed)
    // A file copied from another workspace is not this workspace's decision.
    if (document.workspaceId !== workspace.id) return {}
    return normalizeCodevalancheWorkspaceGitSettingsOverrides(document.overrides)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {}
    if (error instanceof SyntaxError || error instanceof z.ZodError) return {}
    throw error
  }
}

/** Pure merge, separated from I/O so the layering itself is testable. */
export function mergeCodevalancheWorkspaceGitSettings(input: {
  readonly app: CodevalancheDesktopGitSettings
  readonly overrides: CodevalancheWorkspaceGitSettingsOverrides
}): CodevalancheWorkspaceGitSettingsResolution {
  const effective: Record<string, unknown> = { ...createDefaultCodevalancheDesktopGitSettings(), ...input.app }
  const sources: Record<string, "workspace" | "app"> = {}
  for (const key of CODEVALANCHE_WORKSPACE_GIT_SETTINGS_KEYS) {
    const override = input.overrides[key]
    if (override !== undefined) {
      effective[key] = override
      sources[key] = "workspace"
    } else {
      sources[key] = "app"
    }
  }
  return {
    effective: effective as CodevalancheDesktopGitSettings,
    app: input.app,
    overrides: input.overrides,
    sources: sources as CodevalancheWorkspaceGitSettingsResolution["sources"],
  }
}

/**
 * The one resolver. App-wide values come from the Desktop settings authority
 * (read-fail-soft, like every other workbench preference), the overrides from
 * this workspace's own file.
 */
export async function resolveCodevalancheWorkspaceGitSettings(input: {
  readonly workspace: { readonly id: string; readonly rootDir: string }
  readonly env?: Record<string, string | undefined>
  readonly readText?: (filePath: string) => Promise<string>
}): Promise<CodevalancheWorkspaceGitSettingsResolution> {
  const [app, overrides] = await Promise.all([
    readCodevalancheDesktopGitSettings({
      env: input.env ?? getEnvironment(),
      readText: input.readText ?? ((filePath) => readFile(filePath, "utf8")),
    }),
    readCodevalancheWorkspaceGitSettingsOverrides(input.workspace),
  ])
  return mergeCodevalancheWorkspaceGitSettings({ app, overrides })
}

/**
 * A NEW branch name under the prefix that is not already taken: the prefixed
 * name, else the same with -2, -3, … (the composer's "New worktree" picks an
 * unprefixed free name, and the prefix could land it on an existing branch).
 */
export function resolveCodevalanchePrefixedNewBranchName(input: {
  readonly branchPrefix: string
  readonly name: string
  readonly taken: Iterable<string>
}): string {
  const prefixed = applyCodevalancheGitBranchPrefix({ branchPrefix: input.branchPrefix, name: input.name })
  const taken = new Set(input.taken)
  if (!taken.has(prefixed)) return prefixed
  for (let index = 2; index < 500; index += 1) {
    const candidate = `${prefixed}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${prefixed}-${taken.size + 1}`
}

/**
 * The branch name Codevalanche creates for a requested name under a prefix.
 * Idempotent: a name that already carries the prefix is returned as is, so a
 * user who typed the full name does not get it doubled.
 */
export function applyCodevalancheGitBranchPrefix(input: {
  readonly branchPrefix: string
  readonly name: string
}): string {
  const name = input.name.trim()
  const prefix = normalizeCodevalancheDesktopGitBranchPrefix(input.branchPrefix)
  if (!prefix || !name) return name
  const separator = prefix.endsWith("/") ? "" : "/"
  const full = `${prefix}${separator}`
  return name.startsWith(full) ? name : `${full}${name.replace(/^\/+/, "")}`
}
