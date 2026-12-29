import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceCompareResult,
  CodevalancheWorkspaceConformanceReport,
  CodevalancheWorkspaceTreeEntry,
} from "./workspaceSchemas.ts"

export type CodevalancheWorkspaceProjectFileRecord = {
  path: string
  name: string
  size?: number
}

export type CodevalancheWorkspaceProjectFileKind =
  | "route"
  | "component"
  | "contract"
  | "config"
  | "docs"
  | "style"
  | "asset"
  | "source"

export type CodevalancheWorkspaceProjectFileSummary = {
  fileCount: number
  routeCount: number
  componentCount: number
  contractCount: number
  totalBytes: number
}

type CodevalancheWorkspaceProjectFileInsight = CodevalancheWorkspaceProjectFileRecord & {
  kind: CodevalancheWorkspaceProjectFileKind
  kindLabel: string
  issueCount: number
  touchedByAgent: boolean
}

export type CodevalancheWorkspaceProjectIntelligenceReport = {
  workspaceId: string
  sourceOfTruth: "tier2_code"
  summary: CodevalancheWorkspaceProjectFileSummary
  files: CodevalancheWorkspaceProjectFileInsight[]
  generatedAt: string
}

export function flattenCodevalancheWorkspaceTree(
  entries: CodevalancheWorkspaceTreeEntry[],
  /** Q44 (lot C): leave out what git ignores, for counts that describe the project. */
  options: { skipIgnored?: boolean } = {},
): CodevalancheWorkspaceProjectFileRecord[] {
  const files: CodevalancheWorkspaceProjectFileRecord[] = []
  for (const entry of entries) {
    if (options.skipIgnored && entry.ignored) continue
    if (entry.kind === "file") {
      files.push({ path: entry.path, name: entry.name, size: entry.size })
      continue
    }
    files.push(...flattenCodevalancheWorkspaceTree(entry.children || [], options))
  }
  return files.sort((left, right) => left.path.localeCompare(right.path))
}

export function filterCodevalancheWorkspaceTree(
  entries: CodevalancheWorkspaceTreeEntry[],
  query: string,
): CodevalancheWorkspaceTreeEntry[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) {
    return entries
  }

  const filtered: CodevalancheWorkspaceTreeEntry[] = []
  for (const entry of entries) {
    const matchesSelf = [
      entry.name,
      entry.path,
      getCodevalancheWorkspaceProjectFileKindLabel(getCodevalancheWorkspaceProjectFileKind(entry.path)),
    ]
      .join(" ")
      .toLowerCase()
      .includes(normalized)

    if (entry.kind === "file") {
      if (matchesSelf) {
        filtered.push(entry)
      }
      continue
    }

    const children = filterCodevalancheWorkspaceTree(entry.children || [], normalized)
    if (matchesSelf || children.length > 0) {
      filtered.push({ ...entry, children })
    }
  }
  return filtered
}

export function summarizeCodevalancheWorkspaceProjectFiles(
  files: CodevalancheWorkspaceProjectFileRecord[],
): CodevalancheWorkspaceProjectFileSummary {
  return files.reduce<CodevalancheWorkspaceProjectFileSummary>(
    (summary, file) => {
      const kind = getCodevalancheWorkspaceProjectFileKind(file.path)
      summary.fileCount += 1
      summary.totalBytes += file.size || 0
      if (kind === "route") summary.routeCount += 1
      if (kind === "component") summary.componentCount += 1
      if (kind === "contract") summary.contractCount += 1
      return summary
    },
    {
      fileCount: 0,
      routeCount: 0,
      componentCount: 0,
      contractCount: 0,
      totalBytes: 0,
    },
  )
}

function buildCodevalancheWorkspaceProjectFileInsights(input: {
  files: CodevalancheWorkspaceProjectFileRecord[]
  conformance: CodevalancheWorkspaceConformanceReport | null
  runs: CodevalancheWorkspaceAgentLoopRun[]
}): CodevalancheWorkspaceProjectFileInsight[] {
  const issueCountsByPath = buildCodevalancheWorkspaceIssueCountsByPath(input.conformance)
  const touchedPathSet = buildCodevalancheWorkspaceTouchedPathSet(input.runs)
  return input.files.map((file) => {
    const kind = getCodevalancheWorkspaceProjectFileKind(file.path)
    return {
      ...file,
      kind,
      kindLabel: getCodevalancheWorkspaceProjectFileKindLabel(kind),
      issueCount: issueCountsByPath.get(file.path) || 0,
      touchedByAgent: touchedPathSet.has(file.path),
    }
  })
}

export function buildCodevalancheWorkspaceProjectIntelligenceReport(input: {
  workspaceId: string
  tree: CodevalancheWorkspaceTreeEntry[]
  conformance: CodevalancheWorkspaceConformanceReport | null
  runs: CodevalancheWorkspaceAgentLoopRun[]
  generatedAt?: string
}): CodevalancheWorkspaceProjectIntelligenceReport {
  const files = flattenCodevalancheWorkspaceTree(input.tree)
  return {
    workspaceId: input.workspaceId,
    sourceOfTruth: "tier2_code",
    summary: summarizeCodevalancheWorkspaceProjectFiles(files),
    files: buildCodevalancheWorkspaceProjectFileInsights({
      files,
      conformance: input.conformance,
      runs: input.runs,
    }),
    generatedAt: input.generatedAt || new Date().toISOString(),
  }
}

export function buildCodevalancheWorkspaceIssueCountsByPath(
  report: CodevalancheWorkspaceConformanceReport | null,
) {
  const counts = new Map<string, number>()
  for (const issue of report?.issues || []) {
    counts.set(issue.sourceFile, (counts.get(issue.sourceFile) || 0) + 1)
  }
  return counts
}

export function buildCodevalancheWorkspaceDiffStatusByPath(
  report: CodevalancheWorkspaceCompareResult | null,
) {
  const statuses = new Map<string, CodevalancheWorkspaceCompareResult["files"][number]["status"]>()
  for (const file of report?.files || []) {
    statuses.set(file.path, file.status)
  }
  return statuses
}

export function buildCodevalancheWorkspaceTouchedPathSet(runs: CodevalancheWorkspaceAgentLoopRun[]) {
  const paths = new Set<string>()
  for (const run of runs) {
    for (const path of run.changedPaths ?? []) {
      paths.add(path)
    }
  }
  return paths
}

export function countCodevalancheWorkspaceCodeLines(value: string) {
  if (!value) {
    return 0
  }
  return value.split(/\r\n|\r|\n/).length
}

export function getCodevalancheWorkspaceProjectFileKind(path: string): CodevalancheWorkspaceProjectFileKind {
  const normalized = path.replace(/\\/g, "/").toLowerCase()
  const fileName = normalized.split("/").pop() || normalized

  if (
    normalized.startsWith("app/")
    && /^(page|layout|loading|error|not-found|route)\.(tsx|ts|jsx|js)$/.test(fileName)
  ) {
    return "route"
  }
  if (normalized.startsWith("components/")) {
    return "component"
  }
  if (
    normalized.startsWith("lib/contracts/")
    || normalized.includes("/contracts/")
    || normalized.includes("schema")
    || normalized.includes("validation")
  ) {
    return "contract"
  }
  if (normalized.endsWith(".css") || normalized.endsWith(".scss")) {
    return "style"
  }
  if (normalized.endsWith(".md") || normalized.startsWith("docs/")) {
    return "docs"
  }
  if (
    normalized.startsWith("public/")
    || /\.(png|jpg|jpeg|gif|svg|webp|ico)$/.test(normalized)
  ) {
    return "asset"
  }
  if (
    fileName === "package.json"
    || fileName === "tsconfig.json"
    || fileName === "components.json"
    || fileName.startsWith(".")
    || fileName.includes("config")
    || normalized.includes("/config/")
  ) {
    return "config"
  }
  return "source"
}

export function getCodevalancheWorkspaceProjectFileKindLabel(
  kind: CodevalancheWorkspaceProjectFileKind,
) {
  switch (kind) {
    case "route":
      return "Route"
    case "component":
      return "Component"
    case "contract":
      return "Contract"
    case "config":
      return "Config"
    case "docs":
      return "Docs"
    case "style":
      return "Style"
    case "asset":
      return "Asset"
    default:
      return "Source"
  }
}
