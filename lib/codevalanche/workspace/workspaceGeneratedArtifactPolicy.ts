/**
 * Framework-neutral generated/cache directories that must not become source
 * context, file-tree noise, or sandbox upload input. This is about provenance
 * (derived artifacts versus authored source), not about allowing particular
 * frameworks or project types.
 */
export const CODEVALANCHE_WORKSPACE_GENERATED_DIRECTORY_NAMES = new Set([
  ".angular",
  ".cache",
  ".creator",
  ".creator-worktrees",
  ".codex-run",
  ".git",
  ".next",
  ".nuxt",
  ".parcel-cache",
  ".pytest_cache",
  ".svelte-kit",
  ".turbo",
  ".venv",
  ".vite",
  "__pycache__",
  "node_modules",
  "venv",
])

// These names commonly hold build output at the project root, but they are also
// legitimate authored route/module names deeper in a project (for example
// app/target or src/build). Treating them as generated at every depth silently
// removes valid source from the agent's context.
export const CODEVALANCHE_WORKSPACE_ROOT_GENERATED_DIRECTORY_NAMES = new Set([
  "build",
  "coverage",
  "dist",
  "out",
  "target",
])

export function isCodevalancheWorkspaceGeneratedDirectoryName(
  name: string,
  parentRelativePath = "",
) {
  const normalizedName = name.trim().toLowerCase()
  return CODEVALANCHE_WORKSPACE_GENERATED_DIRECTORY_NAMES.has(normalizedName)
    || (!parentRelativePath && CODEVALANCHE_WORKSPACE_ROOT_GENERATED_DIRECTORY_NAMES.has(normalizedName))
}
