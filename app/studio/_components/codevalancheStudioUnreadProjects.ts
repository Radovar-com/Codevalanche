import { readCodevalancheStudioFormattingLocale } from "../../../lib/localization/codevalancheStudioLocalization.ts"

const NAMED = 3

/** The projects a section could not read, for one sentence: the first few by name, the others counted. */
export function nameCodevalancheStudioUnreadProjects(projects: readonly string[]): string {
  // A project's name keeps its own direction inside a sentence of another.
  const items = [...projects.slice(0, NAMED), ...(projects.length > NAMED ? [`+${projects.length - NAMED}`] : [])].map(name => `\u2068${name}\u2069`)
  try { return new Intl.ListFormat(readCodevalancheStudioFormattingLocale(), { style: "long", type: "conjunction" }).format(items) } catch { return items.join(", ") }
}
