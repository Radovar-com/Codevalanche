/** The one spelling of a path inside a project, for the contracts and the path policy alike. */
export function normalizeCodevalancheWorkspaceRelativePath(relativePath: string) {
  // Whitespace is filename data. Trimming it can select a different existing
  // file; unsupported spellings must be refused by validation, never repaired.
  let normalized = relativePath.replace(/\\/g, "/").replace(/\/+/g, "/")
  while (normalized.startsWith("./")) normalized = normalized.slice(2)
  return normalized
}
