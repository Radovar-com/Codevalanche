import type {
  CodevalancheWorkspaceFidelityMode,
  CodevalancheWorkspaceTemplateId,
} from "./workspaceTypes.ts"
import {
  CODEVALANCHE_WORKSPACE_START_SPEC_PATH,
  type CodevalancheWorkspaceStartSpecDocument,
} from "./schemas/start-spec.ts"
import { buildGeneralCodeProjectIntakeMarkdown } from "./workspaceTemplateIntakeMarkdown.ts"

export type WorkspaceTemplateFile = {
  path: string
  content: string
}

/**
 * A new Codevalanche workspace is deliberately stack-neutral. Codevalanche supplies only
 * its own metadata; the agent chooses project files from the user's request.
 */
export function getWorkspaceTemplateFiles(input: {
  name: string
  templateId: CodevalancheWorkspaceTemplateId
  fidelityMode?: CodevalancheWorkspaceFidelityMode
  brief?: string | null
  specDocument?: CodevalancheWorkspaceStartSpecDocument | null
}): WorkspaceTemplateFile[] {
  const brief = input.brief?.trim()
    || "No user brief was supplied at project creation. Use the next prompt as the project goal."

  return [
    ...buildStartSpecTemplateFiles(input.specDocument),
    {
      path: ".gitignore",
      content: [
        ".creator",
        ".env*",
        "node_modules",
        "dist",
        "build",
        ".next",
        ".venv",
        "__pycache__",
        ".DS_Store",
        "",
      ].join("\n"),
    },
    {
      path: "README.md",
      content: [
        `# ${input.name}`,
        "",
        "General code project created by Codevalanche.",
        "",
        "## Purpose",
        "",
        brief,
        "",
        "## Notes",
        "",
        "- Add the stack, package manager, build scripts, and tests that fit the requested product.",
        "- Use reviewed diffs for dependency and configuration changes.",
        "",
      ].join("\n"),
    },
    {
      path: "docs/codevalanche-intake.md",
      content: buildGeneralCodeProjectIntakeMarkdown({
        name: input.name,
        templateId: input.templateId,
        fidelityMode: input.fidelityMode || "close",
        brief,
      }),
    },
  ]
}

/**
 * The user's specification is stored verbatim under a short provenance header
 * so the document stays readable and its origin is never guessed later.
 */
function buildStartSpecTemplateFiles(
  specDocument?: CodevalancheWorkspaceStartSpecDocument | null,
): WorkspaceTemplateFile[] {
  const content = specDocument?.content.trim()
  if (!specDocument || !content) {
    return []
  }

  return [{
    path: CODEVALANCHE_WORKSPACE_START_SPEC_PATH,
    content: [
      "# Project specification",
      "",
      `Supplied at project start as \`${specDocument.fileName}\`.`,
      "",
      content,
      "",
    ].join("\n"),
  }]
}
