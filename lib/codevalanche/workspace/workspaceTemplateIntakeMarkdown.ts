import type {
  CodevalancheWorkspaceFidelityMode,
  CodevalancheWorkspaceTemplateId,
} from "./workspaceTypes.ts"

export function buildGeneralCodeProjectIntakeMarkdown(input: {
  name: string
  templateId: CodevalancheWorkspaceTemplateId
  fidelityMode: CodevalancheWorkspaceFidelityMode
  brief: string
}) {
  return [
    `# Codevalanche Intake: ${input.name}`,
    "",
    "This document captures the creation-time project brief for a general code workspace.",
    "It is not Tier 1 and it is not a duplicate implementation spec. Tier 2 source code remains the source of truth.",
    "",
    "## Project Brief",
    "",
    input.brief,
    "",
    "## Template Direction",
    "",
    `- Template: \`${input.templateId}\``,
    `- Fidelity mode: \`${input.fidelityMode}\``,
    "- Direction: General-purpose codebase. The implementation may be backend, CLI, native, service, library, web, or mixed stack.",
    "",
    "## Generation Rules",
    "",
    "- Choose the stack and project structure that fit the requested product.",
    "- Keep changes small, reviewable, and backed by runnable checks when the stack provides them.",
    "- Add tests or executable verification close to the behavior being changed.",
    "- Record skipped verification honestly when the requested stack cannot run in the current environment.",
    "",
    "## Acceptance Gate",
    "",
    "- Source files are inspectable in Studio Code tab.",
    "- Dependency/config changes are proposed through reviewed diffs.",
    "- Checks/tests are real for the chosen stack, or explicitly skipped with a reason.",
    "- Export contains source files plus handoff artifacts.",
    "",
  ].join("\n")
}
