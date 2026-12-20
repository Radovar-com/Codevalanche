export type CodevalancheDesktopStudioWorkspaceDescriptor = {
  id: string
  rootDir?: string | null
}

export function resolveCodevalancheDesktopStudioWorkspaceRoot(
  workspace: CodevalancheDesktopStudioWorkspaceDescriptor,
): string | null {
  const rootDir = typeof workspace.rootDir === "string" ? workspace.rootDir.trim() : ""
  return rootDir || null
}
