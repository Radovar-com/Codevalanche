import { normalizeConversationSearchNeedle } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
export type CodevalancheStudioChangedFilesTreeNode = {
  key: string
  kind: "directory" | "file"
  label: string
  path: string
  children: CodevalancheStudioChangedFilesTreeNode[]
}

type MutableDirectory = {
  name: string
  path: string
  directories: Map<string, MutableDirectory>
  files: Map<string, { name: string; path: string }>
}

const NATURAL_PATH_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
})

export function buildCodevalancheStudioChangedFilesTree(
  changedPaths: readonly string[],
): CodevalancheStudioChangedFilesTreeNode[] {
  const root = createMutableDirectory("", "")
  for (const originalPath of new Set(changedPaths.map((path) => path.trim()).filter(Boolean))) {
    const segments = originalPath.replaceAll("\\", "/").split("/").filter(Boolean)
    if (segments.length === 0) continue
    let directory = root
    for (const segment of segments.slice(0, -1)) {
      const nextPath = directory.path ? `${directory.path}/${segment}` : segment
      let child = directory.directories.get(segment)
      if (!child) {
        child = createMutableDirectory(segment, nextPath)
        directory.directories.set(segment, child)
      }
      directory = child
    }
    directory.files.set(originalPath, { name: segments.at(-1)!, path: originalPath })
  }
  return materializeChildren(root)
}

export function filterCodevalancheStudioChangedFilesTree(
  nodes: readonly CodevalancheStudioChangedFilesTreeNode[],
  query: string,
): CodevalancheStudioChangedFilesTreeNode[] {
  const normalizedQuery = normalizeConversationSearchNeedle(query)
  if (!normalizedQuery) return [...nodes]
  return nodes.flatMap((node) => {
    const children = filterCodevalancheStudioChangedFilesTree(node.children, normalizedQuery)
    if (normalizeConversationSearchNeedle(node.path).includes(normalizedQuery) || children.length > 0) {
      return [{ ...node, children }]
    }
    return []
  })
}

function createMutableDirectory(name: string, path: string): MutableDirectory {
  return { name, path, directories: new Map(), files: new Map() }
}

function materializeChildren(directory: MutableDirectory): CodevalancheStudioChangedFilesTreeNode[] {
  const directories = [...directory.directories.values()].map((child) => (
    materializeDirectory(child, directory.files.has(child.path))
  ))
  const files = [...directory.files.values()].map((file): CodevalancheStudioChangedFilesTreeNode => ({
    key: `file:${file.path}`,
    kind: "file",
    label: file.name,
    path: file.path,
    children: [],
  }))
  return [...directories, ...files].sort(compareNodes)
}

function materializeDirectory(directory: MutableDirectory, hasFileCollision: boolean): CodevalancheStudioChangedFilesTreeNode {
  const labels = [directory.name]
  let terminal = directory
  while (!hasFileCollision && terminal.files.size === 0 && terminal.directories.size === 1) {
    terminal = terminal.directories.values().next().value!
    labels.push(terminal.name)
  }
  return {
    key: `directory:${terminal.path}`,
    kind: "directory",
    label: labels.join("/"),
    path: terminal.path,
    children: materializeChildren(terminal),
  }
}

function compareNodes(left: CodevalancheStudioChangedFilesTreeNode, right: CodevalancheStudioChangedFilesTreeNode) {
  const byLabel = NATURAL_PATH_COLLATOR.compare(left.label, right.label)
  if (byLabel !== 0) return byLabel
  return NATURAL_PATH_COLLATOR.compare(left.key, right.key)
}
