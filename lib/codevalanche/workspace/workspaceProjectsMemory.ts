export type ProjectsMemoryFileInfo = Readonly<{ name: string; path: string; sizeBytes: number; updatedAt: string }>
export type ProjectsMemoryFile = ProjectsMemoryFileInfo & Readonly<{ content: string; version: string }>

type ProjectsMemoryLocation = Readonly<{ inRepo: boolean; folder: string }>
type ProjectsMemoryCliFile = Readonly<{ how: "loaded" | "read"; path: string; name: string; updatedAt: string | null }>

/** What was found again and what is missing since the app last saw this memory; `version` names it when the owner goes on. */
export type ProjectsMemorySeen = Readonly<{ folderUnreadable: true }> | Readonly<{ folderUnreadable?: undefined
  /** The project's folder changed, or only the one the memory is read from; `null`: the same place, a file went. */
  moved: "project" | "memory" | null
  found: readonly string[]; changed: readonly string[]; unreadable: readonly string[]; missing: readonly string[]; version: string }>

/** The project memory view returned by the native Missions route. */
export type ProjectsMemorySnapshot = {
  instructions: { text: string; revision: number; maxChars: number }
  index: ProjectsMemoryFileInfo | null
  topics: ProjectsMemoryFileInfo[]
  limits: Readonly<{ fileBytes: 262144; entries: 200 }>
  location: ProjectsMemoryLocation | undefined
  seen?: ProjectsMemorySeen | null
  cliContext: readonly ProjectsMemoryCliFile[] | undefined
}
