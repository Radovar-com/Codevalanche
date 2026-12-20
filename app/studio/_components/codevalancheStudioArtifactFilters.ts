/**
 * 1.1.36, bug 14 (Maintainer, 8 Nov 2026): the Artifacts list gets a search field
 * and a type filter. Pure: what type a file is, which filters exist for the
 * files at hand (only those with at least one item), and what a search and a
 * filter leave.
 */

export type CodevalancheStudioArtifactType = "image" | "document" | "data" | "web" | "code"
export type CodevalancheStudioArtifactFilter = "all" | "pages" | CodevalancheStudioArtifactType

/** The filter chips, in the order they are shown. */
const CODEVALANCHE_STUDIO_ARTIFACT_FILTER_ORDER: readonly CodevalancheStudioArtifactFilter[] = ["all", "pages", "image", "document", "data", "web", "code"]

const EXTENSIONS: Readonly<Record<Exclude<CodevalancheStudioArtifactType, "code">, readonly string[]>> = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg"],
  document: ["md", "markdown", "txt", "pdf", "docx"],
  data: ["csv", "tsv", "json", "xlsx", "yaml", "yml"],
  web: ["html", "htm"],
}

function extensionOf(path: string): string {
  const name = path.split(/[\\/]/u).pop() ?? ""
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

/** Images, documents, data and web pages by extension; every other text file is code. */
export function classifyCodevalancheStudioArtifact(path: string): CodevalancheStudioArtifactType {
  const extension = extensionOf(path)
  for (const [type, extensions] of Object.entries(EXTENSIONS) as [Exclude<CodevalancheStudioArtifactType, "code">, readonly string[]][]) {
    if (extensions.includes(extension)) return type
  }
  return "code"
}

/** "All" and then only the types that have at least one file, with their counts. */
export function listCodevalancheStudioArtifactFilters(paths: readonly string[], pages = 0): { value: CodevalancheStudioArtifactFilter; count: number }[] {
  const counts = new Map<CodevalancheStudioArtifactFilter, number>([["all", paths.length + pages], ["pages", pages]])
  for (const path of paths) {
    const type = classifyCodevalancheStudioArtifact(path)
    counts.set(type, (counts.get(type) ?? 0) + 1)
  }
  return CODEVALANCHE_STUDIO_ARTIFACT_FILTER_ORDER.filter((value) => (counts.get(value) ?? 0) > 0 || value === "all")
    .map((value) => ({ value, count: counts.get(value) ?? 0 }))
}

const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase()

/** Etapa 3: the page list is searched as the files are: by title and by who made it, every word, ignoring case and accents. */
export function searchCodevalancheStudioPages<T extends { title: string; createdBy?: { agent: string } }>(
  pages: readonly T[], query: string, author: (agent: string | undefined) => string | undefined,
): T[] {
  const terms = fold(query).split(/\s+/u).filter(Boolean)
  return pages.filter(page => terms.every(term => fold(`${page.title} ${author(page.createdBy?.agent) ?? ""}`).includes(term)))
}

/** A search matches the file name or its folder, ignoring case and accents; a filter that no longer exists shows everything. */
export function filterCodevalancheStudioArtifacts<T extends { path: string; agent?: string }>(
  rows: readonly T[],
  input: { query: string; filter: CodevalancheStudioArtifactFilter },
): T[] {
  const terms = fold(input.query).split(/\s+/u).filter(Boolean)
  const available = new Set(listCodevalancheStudioArtifactFilters(rows.map((row) => row.path)).map((option) => option.value))
  const filter = available.has(input.filter) ? input.filter : "all"
  return rows.filter((row) => (filter === "all" || classifyCodevalancheStudioArtifact(row.path) === filter)
    && terms.every((term) => fold(`${row.path} ${row.agent ?? ""}`).includes(term)))
}
