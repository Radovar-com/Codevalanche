import crypto from "node:crypto"
import { existsSync, readFileSync, mkdirSync, realpathSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { isCodevalancheRuntimePackId, readCodevalancheRuntimePackDescriptor, type CodevalancheRuntimePackDescriptor } from "./runtimePackDescriptor.ts"

/** Owner of the activation pointer format; engine-control reads it via scripts/contracts/generate-wire-constants.mjs. */
export const CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT = "codevalanche-runtime-pack-activation/v1"

export type CodevalancheRuntimePackActivePointer = {
  readonly format: typeof CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT
  readonly packId: string
  readonly packRevision: number
  readonly descriptorSha256: string
  readonly payloadRoot: string
  readonly activatedAt: string
  readonly descriptor: CodevalancheRuntimePackDescriptor
}

export function verifyCodevalancheRuntimePackSignature(
  descriptorText: string,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    const publicKey = crypto.createPublicKey(publicKeyPem)
    // Signed over LF-normalized bytes so a CRLF checkout does not unsign.
    const bytes = Buffer.from(descriptorText.replace(/\r\n/g, "\n"), "utf8")
    return crypto.verify(null, bytes, publicKey, Buffer.from(signatureBase64.trim(), "base64"))
  } catch {
    return false
  }
}

export function pointerPath(stateRoot: string, packId: string, kind: "active" | "previous"): string {
  return path.join(/*turbopackIgnore: true*/ stateRoot, "runtime-packs", `${kind}-${packId}.json`)
}

export function readCodevalancheRuntimePackActivePointer(
  stateRoot: string,
  packId: string,
  kind: "active" | "previous" = "active",
): CodevalancheRuntimePackActivePointer | null {
  if (!isCodevalancheRuntimePackId(packId)) return null
  const filePath = pointerPath(stateRoot, packId, kind)
  if (!existsSync(/*turbopackIgnore: true*/ filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")) as CodevalancheRuntimePackActivePointer
    if (parsed.format !== CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT
        && parsed.format !== "creator-runtime-pack-activation/v1") return null
    const descriptor = readCodevalancheRuntimePackDescriptor(parsed.descriptor)
    if (!descriptor) return null
    if (parsed.packId !== packId || descriptor.packId !== packId) return null
    if (!Number.isSafeInteger(parsed.packRevision) || parsed.packRevision < 1) return null
    if (parsed.packRevision !== descriptor.packRevision) return null
    if (typeof parsed.descriptorSha256 !== "string" || !/^[a-f0-9]{64}$/.test(parsed.descriptorSha256)) return null
    const canonicalDescriptorSha256 = crypto.createHash("sha256")
      .update(JSON.stringify(descriptor))
      .digest("hex")
    if (parsed.descriptorSha256 !== canonicalDescriptorSha256) return null
    if (typeof parsed.payloadRoot !== "string" || !parsed.payloadRoot) return null
    return { ...parsed, format: CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT, descriptor }
  } catch {
    return null
  }
}

export function writePointer(stateRoot: string, packId: string, kind: "active" | "previous", pointer: CodevalancheRuntimePackActivePointer): void {
  const filePath = pointerPath(stateRoot, packId, kind)
  mkdirSync(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ filePath), { recursive: true })
  if (realpathSync.native(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ filePath)) !== path.resolve(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ filePath))) throw new Error("runtime_pack_pointer_parent_invalid")
  writeFileAtomicDurableSync(/*turbopackIgnore: true*/ filePath, JSON.stringify(pointer, null, 2))
}

