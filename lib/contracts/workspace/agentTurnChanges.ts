/** The journal records a source path only when the file moved. */
export type AgentTurnChange =
  | { kind: "renamed"; path: string; fromPath: string }
  | { kind: "created" | "modified" | "deleted"; path: string; fromPath?: never }

export function isTurnPath(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex -- refuses control characters in recorded identities
  return typeof value === "string" && value.length > 0 && !/^[\\/]|^[A-Za-z]:|[\u0000-\u001f]/u.test(value)
    && !value.split(/[\\/]/u).some(part => part === ".." || part === "." || part === "")
}

export function isTurnChangeList(changes: unknown): changes is AgentTurnChange[] {
  return Array.isArray(changes) && changes.every(change => {
    if (!change || typeof change !== "object" || Array.isArray(change) || !isTurnPath(change.path)) return false
    if (change.kind === "renamed") return isTurnPath(change.fromPath)
    return change.fromPath === undefined
      && (change.kind === "created" || change.kind === "modified" || change.kind === "deleted")
  })
}
