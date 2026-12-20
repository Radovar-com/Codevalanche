function buildCodevalancheAgentFsWriteRiskKey(input: {
  operation: "write_file" | "edit_file"
  relativePath?: string | null
}): string {
  return `${input.operation}:${normalizeCodevalancheAgentFsWriteRiskPath(input.relativePath)}`
}

export function buildCodevalancheAgentFsWriteRiskKeyForCapability(input: {
  capabilityId: string
  relativePath?: string | null
}): string | null {
  const operation = input.capabilityId === "fs.write_file" ? "write_file"
    : input.capabilityId === "fs.edit_file" ? "edit_file"
      : null
  return operation ? buildCodevalancheAgentFsWriteRiskKey({ operation, relativePath: input.relativePath }) : null
}

function normalizeCodevalancheAgentFsWriteRiskPath(value: string | null | undefined): string {
  const parts: string[] = []
  for (const part of (value || "").trim().replace(/\\/g, "/").replace(/^\/+/, "").split("/")) {
    if (!part || part === ".") continue
    if (part === ".." && parts.length && parts[parts.length - 1] !== "..") {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join("/") || "unknown"
}
