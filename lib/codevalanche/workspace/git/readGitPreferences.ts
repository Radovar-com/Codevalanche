import { z } from "zod"
import { GitSettings } from "../../../generated/contracts/workspace-routes/git-reads.ts"
import { normalizeCodevalancheDesktopGitSettings } from "../../../desktop/settings/index.ts"

type Preference = keyof z.infer<typeof GitSettings>
export type GitPreferenceValues = Partial<z.infer<typeof GitSettings>>
const fields = GitSettings.keyof().options
const values = GitSettings.partial()
const preferences = z.object({
  effective: GitSettings,
  sources: z.record(GitSettings.keyof(), z.enum(["workspace", "app"])),
  overrides: values,
  app: GitSettings.optional(),
})
export type WorkspaceGitPreferences = z.infer<typeof preferences>

function canonical(value: GitPreferenceValues) {
  const normalized = normalizeCodevalancheDesktopGitSettings(value)
  return fields.every(key => {
    const field = value[key]
    return field === undefined || (field === normalized[key] && (typeof field !== "string" || !/[\uD800-\uDFFF]/u.test(field)))
  })
}

const preferencesSaved = z.object({ ok: z.literal(true), error: z.never().optional(), code: z.never().optional() })
const full = preferencesSaved.extend({ settings: preferences })
const legacy = preferencesSaved.partial({ ok: true }).extend({
  settings: z.object({ effective: values, app: z.never().optional(), overrides: z.never().optional(), sources: z.never().optional() }),
})

export function readWorkspaceGitSettings(value: unknown, httpOk: boolean,
  patch?: { key: Preference; value: string | boolean | null }): WorkspaceGitPreferences | null {
  if (!httpOk) return null
  const body = full.safeParse(value).data
  if (!body) return null
  const { effective, sources, overrides, app } = body.settings
  if (!canonical(effective) || (app && !canonical(app))) return null
  for (const key of fields) {
    const overridden = overrides[key] !== undefined
    if (overridden !== (sources[key] === "workspace")) return null
    if (overridden ? overrides[key] !== effective[key] : app && app[key] !== effective[key]) return null
  }
  if (patch) {
    const { key, value } = patch
    if (value === null) {
      if (sources[key] !== "app") return null
    } else {
      const expected = normalizeCodevalancheDesktopGitSettings({ [key]: value })[key]
      // Rust uses String::from_utf16_lossy after the code-unit cut.
      const saved = typeof expected === "string" ? expected.replace(/[\uD800-\uDFFF]/gu, "\ufffd") : expected
      if (typeof value !== typeof expected || overrides[key] !== saved) return null
    }
  }
  return body.settings
}

export function readEffectiveGitSettings(value: unknown, httpOk: boolean): GitPreferenceValues | null {
  if (!httpOk) return null
  const complete = readWorkspaceGitSettings(value, httpOk)
  if (complete) return complete.effective
  const effective = legacy.safeParse(value).data?.settings.effective
  return effective && Object.keys(effective).length && canonical(effective) ? effective : null
}
