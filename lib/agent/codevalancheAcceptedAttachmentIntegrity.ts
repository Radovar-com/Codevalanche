import { createHash } from "node:crypto"
import type { AcceptedAttachmentReference } from "./codevalancheAcceptedAttachmentSnapshot.ts"

export function matchesCodevalancheAcceptedAttachmentMaterial(
  resolved: readonly { attachment: { id: string; batchId: string; fileName: string; mimeType: string; kind: "image" | "document"; sizeBytes: number }; bytes: Uint8Array }[],
  expected: readonly AcceptedAttachmentReference[],
): boolean {
  const byId = new Map(expected.map(reference => [reference.id, reference]))
  if (byId.size !== expected.length || resolved.length !== expected.length
    || new Set(resolved.map(file => file.attachment.id)).size !== resolved.length) return false
  return resolved.every(({ attachment, bytes }) => {
    const reference = byId.get(attachment.id)
    return Boolean(reference && reference.batchId === attachment.batchId && reference.fileName === attachment.fileName
      && reference.mimeType === attachment.mimeType && reference.kind === attachment.kind
      && reference.sizeBytes === attachment.sizeBytes && reference.sizeBytes === bytes.byteLength
      && reference.sha256 === createHash("sha256").update(bytes).digest("hex"))
  })
}
