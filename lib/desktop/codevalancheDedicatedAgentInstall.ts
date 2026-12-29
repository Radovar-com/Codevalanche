/** Server-selected vendor pin. A request body or a locally computed digest is not publisher provenance. */
export type CodevalancheDedicatedAgentArtifact = {
  agentId: string; version: string; source: string; publisherManifest: string
  format: "zip" | "tar" | "file"; command: string; args: readonly string[]
  /** Official npm platform archives may contain the unchanged executable compressed with Brotli. */
  compressedCommand?: string
  checksum: { algorithm: "sha256" | "sha512"; hex: string }
}
