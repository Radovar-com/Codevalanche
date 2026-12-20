/** Read-only Projects resource inventory copy; native model and harness names remain data. */
export const CODEVALANCHE_STUDIO_PROJECTS_RESOURCES_LOCALE_KEYS = [
  "studio.projects.resources.title",
  "studio.projects.resources.inspect",
  "studio.projects.resources.reload",
  "studio.projects.resources.more",
  "studio.projects.resources.currentModel",
  "studio.projects.resources.empty",
  "studio.projects.resources.changed",
  "studio.projects.resources.failed",
  "studio.projects.resources.quotaUnknown",
  "studio.projects.resources.quotaStale",
  "studio.projects.resources.quotaKnown",
  "studio.projects.resources.costUnknown",
  "studio.projects.resources.dispatchExperimental",
  "studio.projects.resources.dispatchBlocked",
  "studio.projects.resources.dispatchUnknown",
  "studio.projects.resources.liveVerified",
  "studio.projects.resources.liveUnqualified",
  "studio.projects.resources.availability.ready",
  "studio.projects.resources.availability.limited",
  "studio.projects.resources.availability.blocked",
  "studio.projects.resources.availability.stale",
  "studio.projects.resources.availability.unknown",
] as const

/** Placeholders are checked against every shipped language. */
export const CODEVALANCHE_STUDIO_PROJECTS_RESOURCES_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.projects.resources.quotaKnown": ["value", "unit"],
  "studio.projects.resources.inspect": ["model"],
}
