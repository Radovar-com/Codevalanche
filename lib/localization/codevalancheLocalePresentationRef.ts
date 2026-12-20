import {
  CODEVALANCHE_DEFAULT_TIME_PRESENTATION,
  type CodevalancheTimePresentation,
} from "./codevalancheTimeFormat.ts"

/**
 * The current presentation, for formatters that are not React and not clients.
 *
 * WHY THIS EXISTS. `formatCodevalancheDesktopReleaseNotesDate` and its
 * neighbours are plain functions called from render paths that never had a
 * locale in scope, which is exactly how they ended up hardcoding `"en-US"`. A
 * hook cannot reach them, and threading a presentation argument through every
 * caller would be a large edit across files this work does not own.
 *
 * IT IS A CACHE, NOT AN AUTHORITY. Nothing persists here and nothing reads it
 * to decide what to save. The localization runtime — which reads the settings
 * file — publishes into it, and formatters read the last published value. Before
 * the runtime has answered, and on the server, it holds the shipped default,
 * which is the same answer the old hardcoded string gave.
 */
let current: CodevalancheTimePresentation = CODEVALANCHE_DEFAULT_TIME_PRESENTATION

export function publishCodevalancheTimePresentation(presentation: CodevalancheTimePresentation): void {
  current = presentation
}

export function getCodevalancheTimePresentation(): CodevalancheTimePresentation {
  return current
}

/** Test seam: restore the shipped default between cases. */
export function resetCodevalancheTimePresentation(): void {
  current = CODEVALANCHE_DEFAULT_TIME_PRESENTATION
}
