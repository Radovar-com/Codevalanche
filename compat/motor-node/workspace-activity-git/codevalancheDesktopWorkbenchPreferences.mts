/**
 * Codevalanche Desktop — server-side reads and writes of the workbench
 * preferences (diff whitespace, remembered Add Project folder).
 *
 * WHY THIS FILE EXISTS AT ALL. Routes outside `/api/codevalanche-desktop/settings`
 * need two of these values: the compare and git routes need the persisted
 * ignore-whitespace default, and the workspaces route has to record where the
 * last Add Project actually succeeded. The tempting shortcut — a small JSON
 * file, or a cookie, or localStorage — is exactly the "parallel source" that
 * makes Settings and the product disagree forever. So every read here goes
 * through `loadCodevalancheDesktopSettings` and every write goes through
 * `executeCodevalancheDesktopSettingsPut`, which is the same validation, the
 * same merge and the same atomic write the Settings dialog uses.
 *
 * READS FAIL SOFT. A settings file that cannot be read must not stop a user
 * from seeing a diff, so a failed read answers with the DEFAULTS (whitespace
 * shown, no remembered folder) rather than throwing. Both defaults are the
 * conservative answer, so failing soft cannot hide anything from anyone.
 */

import {
  createDefaultCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopProjectsSettings,
  type CodevalancheDesktopGitSettings,
  type CodevalancheDesktopSettings,
} from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import { executeCodevalancheDesktopSettingsPut } from "./codevalancheDesktopSettingsApiContract.mts"
import { loadCodevalancheDesktopSettings } from "../../../lib/desktop/codevalancheDesktopSettingsLoader.ts"

export type CodevalancheDesktopWorkbenchPreferenceIo = {
  readonly env?: Record<string, string | undefined>
  readonly readText?: (filePath: string) => Promise<string>
  readonly writeText?: (filePath: string, text: string) => Promise<void>
}

/**
 * The app-wide Git preferences. Fails soft to the defaults for the same reason
 * the diff read does: a settings file that cannot be read must not stop a
 * commit, and every default is the conservative answer (no prefix, plain
 * pushes, no drafts, no watcher).
 */
export async function readCodevalancheDesktopGitSettings(
  io: CodevalancheDesktopWorkbenchPreferenceIo,
): Promise<CodevalancheDesktopGitSettings> {
  try {
    const loaded = await loadCodevalancheDesktopSettings({ env: io.env, readText: io.readText })
    return normalizeCodevalancheDesktopGitSettings(loaded.settings.git)
  } catch {
    return createDefaultCodevalancheDesktopGitSettings()
  }
}

type CodevalancheDesktopAddProjectMemoryOutcome =
  | { readonly recorded: true; readonly directory: string }
  | { readonly recorded: false; readonly reason: "not_absolute" | "unchanged" | "settings_unwritable" }

/**
 * Remembers where an Add Project just succeeded.
 *
 * `directory` is the folder the picker was BROWSING — the parent of the project
 * root — because that is what the user wants to be looking at next time. The
 * project root itself is now a project; reopening the picker inside it would
 * show its source tree, not its siblings.
 *
 * Never throws and never fails the caller. Adopting a project is the user's
 * real work; a settings file that could not be written is worth an unremembered
 * folder, not a failed adoption.
 */
export async function recordCodevalancheDesktopAddProjectDirectory(input: {
  readonly projectRootDir: string
  readonly resolveParentDirectory: (rootDir: string) => string
} & CodevalancheDesktopWorkbenchPreferenceIo): Promise<CodevalancheDesktopAddProjectMemoryOutcome> {
  const directory = buildCodevalancheDesktopAddProjectMemory({
    projectRootDir: input.projectRootDir,
    resolveParentDirectory: input.resolveParentDirectory,
  })
  if (!directory) return { recorded: false, reason: "not_absolute" }
  if (!input.writeText) return { recorded: false, reason: "settings_unwritable" }

  try {
    let unchanged = false
    const result = await executeCodevalancheDesktopSettingsPut({
      env: input.env,
      readText: input.readText,
      writeText: input.writeText,
      ensureDir: async () => { /* the atomic writer creates the parent directory */ },
      updateSettings: current => {
        const next = withCodevalancheDesktopAddProjectDirectory(current, directory)
        unchanged = next === current
        return next
      },
    })
    return result.ok
      ? unchanged ? { recorded: false, reason: "unchanged" } : { recorded: true, directory }
      : { recorded: false, reason: "settings_unwritable" }
  } catch {
    return { recorded: false, reason: "settings_unwritable" }
  }
}

/**
 * Settings with `directory` remembered as the last Add Project folder; the
 * same object when it already is. The other projects settings stay as they
 * are (n10-G3a: agents at once, "Pause everything").
 */
export function withCodevalancheDesktopAddProjectDirectory(current: CodevalancheDesktopSettings, directory: string): CodevalancheDesktopSettings {
  const projects = normalizeCodevalancheDesktopProjectsSettings(current.projects)
  return projects.lastAddProjectDirectory === directory ? current : { ...current, projects: { ...projects, lastAddProjectDirectory: directory } }
}

/**
 * The directory to remember for a given project root, or null when the root is
 * not an absolute path this product could ever browse back to.
 *
 * Pure, and separated from the write above so the "which folder do we remember"
 * decision is testable without a filesystem.
 */
function buildCodevalancheDesktopAddProjectMemory(input: {
  readonly projectRootDir: string
  readonly resolveParentDirectory: (rootDir: string) => string
}): string | null {
  const rootDir = input.projectRootDir.trim()
  const absolute = /^[a-z]:[\\/]/i.test(rootDir) || rootDir.startsWith("\\\\") || rootDir.startsWith("/")
  if (!absolute) return null
  const parent = input.resolveParentDirectory(rootDir).trim()
  // A drive root (or filesystem root) is its own parent. Remembering it is
  // still better than remembering nothing: it is where the folder lives.
  return parent.length > 0 ? parent : rootDir
}
