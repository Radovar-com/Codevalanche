export type ProjectsMemoryFileInfo = Readonly<{ name: string; path: string; sizeBytes: number; updatedAt: string }>
export type ProjectsMemoryFile = ProjectsMemoryFileInfo & Readonly<{ content: string; version: string }>

type ProjectsMemoryLocation = Readonly<{ inRepo: boolean; folder: string }>
type ProjectsMemoryCliFile = Readonly<{ how: "loaded" | "read"; path: string; name: string; updatedAt: string | null }>

/** The project memory view returned by the native Missions route. */
export type ProjectsMemorySnapshot = {
  instructions: { text: string; revision: number; maxChars: number }
  index: ProjectsMemoryFileInfo | null
  topics: ProjectsMemoryFileInfo[]
  limits: Readonly<{ fileBytes: 262144; entries: 200 }>
  location: ProjectsMemoryLocation | undefined
  cliContext: readonly ProjectsMemoryCliFile[] | undefined
}
