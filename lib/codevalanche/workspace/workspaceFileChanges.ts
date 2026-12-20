import type { CodevalancheWorkspaceAssistantFileChange } from "./workspaceSchemas.ts"

export function buildWorkspaceFileChangeSummary(input: {
  path: string
  previousContent: string | null
  nextContent: string | null
}): CodevalancheWorkspaceAssistantFileChange {
  const previousLineCount = countContentLines(input.previousContent)
  const nextLineCount = countContentLines(input.nextContent)

  return {
    path: input.path,
    changeType: resolveChangeType(input.previousContent, input.nextContent),
    previousLineCount,
    nextLineCount,
    lineDelta: nextLineCount - previousLineCount,
  }
}

function resolveChangeType(previousContent: string | null, nextContent: string | null) {
  if (previousContent === nextContent) {
    return "noop" as const
  }
  if (nextContent === null) {
    return "deleted" as const
  }
  if (previousContent === null) {
    return "created" as const
  }
  return "updated" as const
}

export function countContentLines(content: string | null) {
  if (!content) {
    return 0
  }

  return content.split(/\r?\n/).filter((line, index, lines) =>
    !(index === lines.length - 1 && line === ""),
  ).length
}
