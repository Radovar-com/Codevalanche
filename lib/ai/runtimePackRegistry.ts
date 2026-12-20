import crypto from "node:crypto"
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs"
import { open } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"

import {
  readCodevalancheRuntimePackDescriptor,
  type CodevalancheRuntimePackDescriptor,
  type CodevalancheRuntimePackOperation,
} from "./runtimePackDescriptor.ts"
import { verifyCodevalancheRuntimePackSignature } from "./runtimePackPointers.ts"
import { narrowCodevalancheHarnessManifestTrustedKeyPems, narrowCodevalancheRuntimePackSigningKeyPem } from "../desktop/codevalancheDesktopTrustAnchors.ts"
import { readCodevalancheRuntimePackActivePointer } from "./runtimePackPointers.ts"
import {
  CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES,
  CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES,
  CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE,
  CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_MAX_BYTES,
  HARNESS_MANIFEST_MIN_REVISION,
  parseCodevalancheHarnessManifest,
  parseCodevalancheHarnessManifestTrustedKeys,
  resolveCodevalancheHarnessCodexPackSource,
  verifyCodevalancheHarnessManifestSignatureWithTrustedKeys,
} from "../desktop/codevalancheDesktopHarnessManifest.ts"

/**
 * The runtime pack REGISTRY (F8, WO-LOCAL-RUNTIME-BUS): which engine serves
 * which OPERATION — and nothing else. There is deliberately no provider id
 * here, no model name, no picker dimension: the F8 acceptance criterion is
 * that a second engine is a ROW OF DATA, and this module is where that row
 * resolves. A caller asks "who serves transcribe?" and receives a verified
 * descriptor plus the path its entrypoint actually lives at.
 *
 * Verification at resolution: the committed descriptor must carry a committed
 * signature that verifies against the PINNED key, and the entrypoint must
 * exist on disk. A pack that fails either simply does not resolve — an absent
 * capability, never a broken one.
 */

export type CodevalancheRuntimePackResolution = {
  readonly descriptor: CodevalancheRuntimePackDescriptor
  readonly payloadRoot: string
  readonly entrypointPath: string
}

import { ON_DEMAND_RUNTIME_PACK_SOURCES, type CodevalancheRuntimePackSource } from "./runtimePackSources.ts"
export { listCodevalancheRuntimePackSources, type CodevalancheRuntimePackSource } from "./runtimePackSources.ts"

const PACKS_DIR = () => path.join(process.cwd(), "desktop", "runtime-packs")
const PINNED_KEY = () => path.join(PACKS_DIR(), "codevalanche-pack-signing-public.pem")
const require = createRequire(import.meta.url)

type CodevalancheRuntimePackPublisherIdentity = {
  readonly status: string
  readonly subjectSha256: string | null
  readonly thumbprintSha256: string | null
}

type CodevalancheRuntimePackPublisherIdentityReader = (entrypointPath: string) => CodevalancheRuntimePackPublisherIdentity | null
type CodevalancheRuntimePackPublisherIdentityAsyncReader = (entrypointPath: string) => Promise<CodevalancheRuntimePackPublisherIdentity | null>

type CodevalancheRuntimePackResolutionOverrides = {
  readonly pointerKind?: "active" | "previous"
  readonly stateRoot?: string
  readonly resourcesPath?: string
  readonly runtimePacksRoot?: string
  readonly readPublisherIdentity?: CodevalancheRuntimePackPublisherIdentityReader
  /**
   * #167: the same check without holding the thread, for
   * `prepareCodevalancheRuntimePackById`. Without it, a stand-in
   * `readPublisherIdentity` answers there too, and the real reader's twin
   * (`readCodevalancheProcessSupervisorAuthenticodeIdentityAsync`) answers
   * for the real one.
   */
  readonly readPublisherIdentityAsync?: CodevalancheRuntimePackPublisherIdentityAsyncReader
}

type CodevalancheRuntimePackVerificationInput = {
  readonly stateRoot: string
  readonly runtimePacksRoot: string
  readonly readPublisherIdentity?: CodevalancheRuntimePackPublisherIdentityReader
  readonly readPublisherIdentityAsync?: CodevalancheRuntimePackPublisherIdentityAsyncReader
  readonly pointerKind?: "active" | "previous"
}

/**
 * Payload roots for the VENDORED packs in this repository's working layout.
 * A pack activated out-of-band (F6) carries its payload root in its
 * activation pointer instead; the activation store wins when present.
 *
 * TRACER LAW (2026-08-30): never write a statically-evaluable path expression
 * that escapes or widens the checkout here. `path.resolve(process.cwd(), "..",
 * ...)` folded under the Next build's file tracer, and together with the
 * broad `path.join(process.cwd(), "desktop")` fallback below it swept the
 * ENTIRE repository into `.next/standalone` (.git included — 45k+ files,
 * multi-GB). `path.dirname(process.cwd())` is byte-identical at runtime but
 * opaque to static analysis, so the machine-local vendored tree is never
 * traced. The only checkout directory this registry may name statically is
 * `desktop/runtime-packs` (small, committed metadata that the standalone
 * server legitimately needs).
 */
const VENDORED_PAYLOAD_ROOTS: Readonly<Record<string, string>> = {
  "whisper-cpp-x64": path.join(path.dirname(process.cwd()), "tools", "whisper-v1.9.2-x64", "pack"),
}

export function resolveCodevalancheRuntimePackById(
  packId: string,
  overrides?: CodevalancheRuntimePackResolutionOverrides,
): CodevalancheRuntimePackResolution | null {
  const located = locateCodevalancheRuntimePack(packId, overrides)
  return located ? resolveVerifiedCodevalancheRuntimePackSource(located.source, located.input) : null
}

/**
 * #167: verifies the pack `resolveCodevalancheRuntimePackById` would resolve
 * with the same overrides, WITHOUT holding the event loop, and records it as
 * verified for this process exactly as that resolution would: the next
 * resolution of the same bytes then only repeats its cheap per-call checks.
 *
 * The first resolution of an activated Codex pack used to be ~3.1 s of
 * synchronous work in the sidecar (0.2.9273, a copy of the owner's r8 pack):
 * 2.7 s waiting on powershell.exe for the Authenticode signature of the 333 MB
 * codex.exe, and ~0.35 s hashing the 457 MB payload. Its first caller is the
 * runtime inventory the first settings read warms, so it landed in the middle
 * of the first /studio document. Here the same reads run asynchronously: the
 * payload in 1 MiB reads with the same identity fence, and the same
 * PowerShell probe as a child process the loop does not wait on.
 *
 * Resolves true when the pack is verified (now or before), false otherwise;
 * never rejects. A refusal records nothing, so the next resolution decides
 * again, synchronously, exactly as it did before. Concurrent calls for the
 * same bytes share one verification.
 */
export function prepareCodevalancheRuntimePackById(
  packId: string,
  overrides?: CodevalancheRuntimePackResolutionOverrides,
): Promise<boolean> {
  try {
    const located = locateCodevalancheRuntimePack(packId, overrides)
    return located ? prepareVerifiedCodevalancheRuntimePackSource(located.source, located.input) : Promise.resolve(false)
  } catch {
    return Promise.resolve(false)
  }
}

function locateCodevalancheRuntimePack(
  packId: string,
  overrides: CodevalancheRuntimePackResolutionOverrides | undefined,
): { readonly source: CodevalancheRuntimePackSource; readonly input: CodevalancheRuntimePackVerificationInput } | null {
  const source = ON_DEMAND_RUNTIME_PACK_SOURCES.find((candidate) => candidate.packId === packId)
  if (!source) return null
  const stateRoot = overrides?.stateRoot
  if (typeof stateRoot !== "string" || !path.isAbsolute(stateRoot)) return null
  // Tracer law (see VENDORED_PAYLOAD_ROOTS): the working-layout fallback must
  // be the fully-static NARROW join (desktop/runtime-packs). The previous
  // shape put `path.join(process.cwd(), "desktop")` inside the `??` chain and
  // the tracer folded that inner join on its own, emitting the whole desktop
  // tree (cargo target trees included) into every standalone build.
  const packagedResourcesRoot = overrides?.resourcesPath
    ?? process.env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?.trim()
  const runtimePacksRoot = overrides?.runtimePacksRoot
    ?? (packagedResourcesRoot == null
      ? PACKS_DIR()
      : path.join(packagedResourcesRoot, "runtime-packs"))
  if (!path.isAbsolute(runtimePacksRoot)) return null
  return {
    source,
    input: {
      stateRoot,
      runtimePacksRoot,
      readPublisherIdentity: overrides?.readPublisherIdentity,
      readPublisherIdentityAsync: overrides?.readPublisherIdentityAsync,
      pointerKind: overrides?.pointerKind,
    },
  }
}

/**
 * Verifies one active selection against a caller-supplied immutable source row.
 * Production calls this only through the closed registry above; the explicit
 * source seam lets focused tests use byte-sized fixtures without weakening the
 * product's two-row authority.
 */
export function resolveVerifiedCodevalancheRuntimePackSource(
  source: CodevalancheRuntimePackSource,
  input: CodevalancheRuntimePackVerificationInput,
): CodevalancheRuntimePackResolution | null {
  const readPublisherIdentity = input.readPublisherIdentity ?? defaultReadPublisherIdentity
  const plan = planCodevalancheRuntimePackVerification(source, input, readPublisherIdentity)
  if (!plan) return null
  if (plan.verified.has(plan.identityKey)) return plan.resolution

  for (const [index, entry] of plan.descriptor.payload.entries()) {
    try {
      // The fence's own identity must be the one recorded above, so the key
      // below names exactly the bytes that were hashed.
      const hashed = hashRegularFileWithIdentityFence(plan.memberPaths[index]!)
      if (hashed.sha256 !== entry.sha256 || hashed.identity !== plan.memberIdentities[index]) return null
    } catch {
      return null
    }
  }

  if (plan.source.publisher.kind === "authenticode+npm") {
    let identity: CodevalancheRuntimePackPublisherIdentity | null
    try {
      identity = readPublisherIdentity(plan.resolution.entrypointPath)
    } catch {
      return null
    }
    if (!isApprovedPublisherIdentity(plan.source.publisher, identity)) return null
  }
  return settleCodevalancheRuntimePackVerification(plan)
}

/**
 * #167: `resolveVerifiedCodevalancheRuntimePackSource`'s verification, without
 * holding the event loop (see `prepareCodevalancheRuntimePackById`). The same
 * plan, the same hashes behind the same identity fence, the same publisher
 * comparison and the same closing entrypoint check, recorded in the same
 * per-process set under the same key and the same reader.
 */
export function prepareVerifiedCodevalancheRuntimePackSource(
  source: CodevalancheRuntimePackSource,
  input: CodevalancheRuntimePackVerificationInput,
): Promise<boolean> {
  const readPublisherIdentity = input.readPublisherIdentity ?? defaultReadPublisherIdentity
  const standIn = input.readPublisherIdentity
  const readPublisherIdentityAsync: CodevalancheRuntimePackPublisherIdentityAsyncReader = input.readPublisherIdentityAsync
    ?? (standIn ? async (entrypointPath) => standIn(entrypointPath) : defaultReadPublisherIdentityAsync)
  let plan: CodevalancheRuntimePackVerificationPlan | null
  try {
    plan = planCodevalancheRuntimePackVerification(source, input, readPublisherIdentity)
  } catch {
    plan = null
  }
  if (!plan) return Promise.resolve(false)
  if (plan.verified.has(plan.identityKey)) return Promise.resolve(true)
  const pending = pendingRuntimePackVerifications(readPublisherIdentity)
  const joined = pending.get(plan.identityKey)
  if (joined) return joined
  const identityKey = plan.identityKey
  const verification = verifyCodevalancheRuntimePackInBackground(plan, readPublisherIdentityAsync)
    .catch(() => false)
    .finally(() => { pending.delete(identityKey) })
  pending.set(identityKey, verification)
  return verification
}

async function verifyCodevalancheRuntimePackInBackground(
  plan: CodevalancheRuntimePackVerificationPlan,
  readPublisherIdentityAsync: CodevalancheRuntimePackPublisherIdentityAsyncReader,
): Promise<boolean> {
  for (const [index, entry] of plan.descriptor.payload.entries()) {
    const hashed = await hashRegularFileWithIdentityFenceAsync(plan.memberPaths[index]!)
    if (hashed.sha256 !== entry.sha256 || hashed.identity !== plan.memberIdentities[index]) return false
  }
  if (plan.source.publisher.kind === "authenticode+npm"
    && !isApprovedPublisherIdentity(plan.source.publisher, await readPublisherIdentityAsync(plan.resolution.entrypointPath))) {
    return false
  }
  return settleCodevalancheRuntimePackVerification(plan) !== null
}

type CodevalancheRuntimePackVerificationPlan = {
  /** The row the bytes are checked against: the signed anchor's when it took over. */
  readonly source: CodevalancheRuntimePackSource
  readonly descriptor: CodevalancheRuntimePackDescriptor
  readonly resolution: CodevalancheRuntimePackResolution
  readonly memberPaths: readonly string[]
  readonly memberIdentities: readonly string[]
  readonly entrypointIndex: number
  readonly identityKey: string
  readonly verified: Set<string>
}

function isApprovedPublisherIdentity(
  publisher: CodevalancheRuntimePackSource["publisher"],
  identity: CodevalancheRuntimePackPublisherIdentity | null,
): boolean {
  if (publisher.kind !== "authenticode+npm") return true
  return Boolean(identity)
    && identity!.status === "valid"
    && identity!.subjectSha256 === publisher.subjectSha256
    && identity!.thumbprintSha256 === publisher.thumbprintSha256
}

/**
 * Everything a resolution checks on every call, and the identity under which
 * its bytes were (or would be) verified. Null is a refusal.
 */
function planCodevalancheRuntimePackVerification(
  source: CodevalancheRuntimePackSource,
  input: CodevalancheRuntimePackVerificationInput,
  readPublisherIdentity: CodevalancheRuntimePackPublisherIdentityReader,
): CodevalancheRuntimePackVerificationPlan | null {
  if (!path.isAbsolute(input.stateRoot) || !path.isAbsolute(input.runtimePacksRoot)) return null
  const pointer = readCodevalancheRuntimePackActivePointer(input.stateRoot, source.packId, input.pointerKind)
  if (!pointer) return null
  const approvedPayloadRoot = path.resolve(input.stateRoot, "runtime-packs", "payloads", `${pointer.descriptor.packId}-r${pointer.descriptor.packRevision}`)
  if (!path.isAbsolute(pointer.payloadRoot) || path.resolve(pointer.payloadRoot) !== approvedPayloadRoot) return null

  let descriptorText = ""
  let descriptor: CodevalancheRuntimePackDescriptor | null
  let canonicalRuntimePacksRoot = ""
  try {
    canonicalRuntimePacksRoot = realpathSync.native(input.runtimePacksRoot)
    const descriptorPath = path.resolve(input.runtimePacksRoot, source.descriptorFile)
    if (!isPathWithin(canonicalRuntimePacksRoot, realpathSync.native(descriptorPath))) return null
    if (!lstatSync(/*turbopackIgnore: true*/ descriptorPath).isFile() || lstatSync(/*turbopackIgnore: true*/ descriptorPath).isSymbolicLink()) return null
    descriptorText = readFileSync(/*turbopackIgnore: true*/ descriptorPath, "utf8")
    // LF-normalized, for the same reason the signature helper is
    // (`runtimePackActivation.ts:73`) and the install path is (`:290`): the
    // descriptor is committed and signed as LF, but `.gitattributes` has
    // `* text=auto`, so git hands Windows a CRLF copy. Hashing the raw bytes
    // here meant a pack could INSTALL — that path already normalized — and then
    // never resolve, a permanent "runtime missing" after a successful install.
    //
    // This forgives ONLY the CRLF pairing git introduces. Any other byte
    // difference still fails the digest, so the pin is not weakened; the
    // descriptor is also parsed from the normalized text so both agree on
    // exactly which bytes were approved.
    const normalizedDescriptorText = descriptorText.replace(/\r\n/g, "\n")
    if (sha256(Buffer.from(normalizedDescriptorText, "utf8")) !== source.descriptorSha256) return null
    descriptorText = normalizedDescriptorText
    descriptor = readCodevalancheRuntimePackDescriptor(JSON.parse(descriptorText))
  } catch {
    descriptor = null
  }
  // An activation keeps the exact signed recommendation that authorized it.
  // Recommendation expiry/replacement affects new installs, not these bytes.
  if (!descriptor || JSON.stringify(pointer.descriptor) !== JSON.stringify(descriptor)) {
    const anchor = readCodevalancheRuntimePackSignedAnchor(pointer.payloadRoot, input.runtimePacksRoot)
    if (!anchor || anchor.source.packId !== source.packId) return null
    source = anchor.source
    descriptorText = anchor.descriptorText
    descriptor = readCodevalancheRuntimePackDescriptor(JSON.parse(descriptorText))
  }
  if (!descriptor || descriptor.packId !== source.packId) return null

  const canonicalDescriptorSha256 = sha256(Buffer.from(JSON.stringify(descriptor), "utf8"))
  if (
    pointer.packId !== source.packId
    || pointer.packRevision !== descriptor.packRevision
    || pointer.descriptorSha256 !== canonicalDescriptorSha256
    || JSON.stringify(pointer.descriptor) !== JSON.stringify(descriptor)
  ) return null

  if (source.publisher.kind === "codevalanche-ed25519+github") {
    if (!canonicalRuntimePacksRoot) return null
    try {
      const signaturePath = path.resolve(input.runtimePacksRoot, source.publisher.signatureFile)
      const publicKeyPath = path.resolve(input.runtimePacksRoot, "codevalanche-pack-signing-public.pem")
      if (!isPathWithin(canonicalRuntimePacksRoot, realpathSync.native(signaturePath))) return null
      if (!isPathWithin(canonicalRuntimePacksRoot, realpathSync.native(publicKeyPath))) return null
      // CV-020: only the compiled pack-signing key; a different file key verifies nothing.
      const publicKeyPem = narrowCodevalancheRuntimePackSigningKeyPem(readFileSync(/*turbopackIgnore: true*/ publicKeyPath, "utf8"))
      if (!publicKeyPem || !verifyCodevalancheRuntimePackSignature(
        descriptorText,
        readFileSync(/*turbopackIgnore: true*/ signaturePath, "utf8"),
        publicKeyPem,
      )) return null
    } catch {
      return null
    }
  }

  let canonicalPayloadParent: string
  let canonicalPayloadRoot: string
  try {
    canonicalPayloadParent = realpathSync.native(path.dirname(approvedPayloadRoot))
    canonicalPayloadRoot = realpathSync.native(approvedPayloadRoot)
    if (!isPathWithin(canonicalPayloadParent, canonicalPayloadRoot)) return null
    const rootStats = lstatSync(/*turbopackIgnore: true*/ approvedPayloadRoot)
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return null
  } catch {
    return null
  }

  // Lot G — G2 (REL-13): every member's containment, size and file identity are
  // checked on every call; its bytes are hashed only when that identity is not
  // one this process already verified. See `verifiedRuntimePackIdentities`.
  const memberPaths: string[] = []
  const memberIdentities: string[] = []
  for (const entry of descriptor.payload) {
    const memberPath = path.resolve(canonicalPayloadRoot, ...entry.file.split("/"))
    if (!isPathWithin(canonicalPayloadRoot, memberPath)) return null
    try {
      const memberStats = lstatSync(/*turbopackIgnore: true*/ memberPath, { bigint: true })
      if (!memberStats.isFile() || memberStats.isSymbolicLink() || memberStats.size !== BigInt(entry.sizeBytes)) return null
      const canonicalMemberPath = realpathSync.native(memberPath)
      if (canonicalMemberPath !== memberPath || !isPathWithin(canonicalPayloadRoot, canonicalMemberPath)) return null
      memberPaths.push(memberPath)
      memberIdentities.push(fileIdentity(memberStats))
    } catch {
      return null
    }
  }

  const entrypointPath = path.resolve(canonicalPayloadRoot, ...descriptor.entrypoint.split("/"))
  const entrypointIndex = descriptor.payload.findIndex((entry) => entry.file === descriptor.entrypoint)
  if (entrypointIndex < 0 || !isPathWithin(canonicalPayloadRoot, entrypointPath)) return null
  const verified = verifiedRuntimePackIdentities(readPublisherIdentity)
  const identityKey = JSON.stringify([
    source.packId, canonicalDescriptorSha256, canonicalPayloadRoot, source.publisher, memberIdentities,
  ])
  return {
    source,
    descriptor,
    resolution: { descriptor, payloadRoot: canonicalPayloadRoot, entrypointPath },
    memberPaths,
    memberIdentities,
    entrypointIndex,
    identityKey,
    verified,
  }
}

/** After the hashes and the publisher check passed: the closing entrypoint check, then the record. */
function settleCodevalancheRuntimePackVerification(
  plan: CodevalancheRuntimePackVerificationPlan,
): CodevalancheRuntimePackResolution | null {
  // Lot G — G2 (REL-13): the entrypoint was hashed in the loop above; hashing
  // it again here only guarded against a change during the publisher check.
  // Its file identity guards the same thing without reading ~400 MB twice.
  try {
    if (fileIdentity(lstatSync(/*turbopackIgnore: true*/ plan.resolution.entrypointPath, { bigint: true })) !== plan.memberIdentities[plan.entrypointIndex]) {
      return null
    }
  } catch {
    return null
  }
  if (plan.verified.size >= 64) plan.verified.clear()
  plan.verified.add(plan.identityKey)
  return plan.resolution
}

export function readCodevalancheRuntimePackSignedAnchor(payloadRoot: string, runtimePacksRoot: string): {
  readonly source: CodevalancheRuntimePackSource
  readonly descriptorText: string
} | null {
  try {
    const parent = path.dirname(payloadRoot)
    const bytes = readBoundedRegularFile(parent, `${payloadRoot}.manifest.json`, CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES)
    const signature = readBoundedRegularFile(parent, `${payloadRoot}.manifest.json.sig`, CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES)
    // CV-020: the file can only NARROW the compiled anchors, never add to them.
    const trustedKeyPems = narrowCodevalancheHarnessManifestTrustedKeyPems(parseCodevalancheHarnessManifestTrustedKeys(readBoundedRegularFile(runtimePacksRoot,
      path.join(runtimePacksRoot, CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE), CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_MAX_BYTES)).map(key => key.publicKeyPem))
    if (!verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(bytes, signature, trustedKeyPems)) return null
    const result = parseCodevalancheHarnessManifest(bytes)
    const manifest = result.manifest
    if (!result.ok || !manifest || manifest.revision < HARNESS_MANIFEST_MIN_REVISION || !manifest.codexPack) return null
    const source = resolveCodevalancheHarnessCodexPackSource(manifest.codexPack)
    return source ? { source, descriptorText: manifest.codexPack.descriptor } : null
  } catch {
    return null
  }
}

function readBoundedRegularFile(root: string, candidate: string, maximum: number): string {
  if (!path.isAbsolute(root) || !isPathWithin(root, candidate)) throw new Error("anchor_path_invalid")
  let current = path.resolve(root)
  if (realpathSync.native(/*turbopackIgnore: true*/ current) !== current || lstatSync(/*turbopackIgnore: true*/ current).isSymbolicLink()) throw new Error("anchor_parent_invalid")
  for (const part of path.relative(root, path.dirname(candidate)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if (lstatSync(/*turbopackIgnore: true*/ current).isSymbolicLink() || realpathSync.native(/*turbopackIgnore: true*/ current) !== current) throw new Error("anchor_parent_invalid")
  }
  const before = lstatSync(/*turbopackIgnore: true*/ candidate, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(maximum) || realpathSync.native(/*turbopackIgnore: true*/ candidate) !== candidate) throw new Error("anchor_file_invalid")
  const handle = openSync(/*turbopackIgnore: true*/ candidate, "r")
  try {
    const opened = fstatSync(handle, { bigint: true })
    if (fileIdentity(before) !== fileIdentity(opened)) throw new Error("anchor_identity_changed")
    const bytes = Buffer.alloc(maximum + 1)
    let length = 0
    while (length < bytes.length) {
      const count = readSync(handle, bytes, length, bytes.length - length, null)
      if (!count) break
      length += count
    }
    if (length > maximum || fileIdentity(before) !== fileIdentity(fstatSync(handle, { bigint: true }))
      || fileIdentity(before) !== fileIdentity(lstatSync(/*turbopackIgnore: true*/ candidate, { bigint: true }))) throw new Error("anchor_identity_changed")
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))
  } finally { closeSync(handle) }
}

/**
 * Lot G — G2 (REL-13): pack identities this process has fully verified (every
 * member hashed against the signed descriptor, and the publisher checked), per
 * publisher reader, so a test's stand-in reader never answers for the real one.
 *
 * An identity is the canonical descriptor digest, the payload root, the source
 * row and, for every member, (dev, ino, size, mtimeNs, ctimeNs). Any write, move
 * or replacement changes at least one of them, and the next resolution then
 * verifies the bytes again. Before, every lookup hashed the whole pack (the
 * entrypoint twice) and ran an Authenticode PowerShell check, synchronously:
 * multi-second freezes on every Codex resolution and every 5 s Local AI poll.
 */
const identitiesKey = Symbol.for("codevalanche.runtime-packs.verified-identities.v1")
const identityOwners = globalThis as typeof globalThis & { [identitiesKey]?: WeakMap<object, Set<string>> }
const verifiedPackIdentitiesByReader = identityOwners[identitiesKey] ??= new WeakMap<object, Set<string>>()

function verifiedRuntimePackIdentities(reader: object): Set<string> {
  let verified = verifiedPackIdentitiesByReader.get(reader)
  if (!verified) {
    verified = new Set()
    verifiedPackIdentitiesByReader.set(reader, verified)
  }
  return verified
}

/** #167: verifications running in the background, per reader like the set above; concurrent callers join. */
const pendingKey = Symbol.for("codevalanche.runtime-packs.pending-verifications.v1")
const pendingOwners = globalThis as typeof globalThis & { [pendingKey]?: WeakMap<object, Map<string, Promise<boolean>>> }
const pendingPackVerificationsByReader = pendingOwners[pendingKey] ??= new WeakMap<object, Map<string, Promise<boolean>>>()

function pendingRuntimePackVerifications(reader: object): Map<string, Promise<boolean>> {
  let pending = pendingPackVerificationsByReader.get(reader)
  if (!pending) {
    pending = new Map()
    pendingPackVerificationsByReader.set(reader, pending)
  }
  return pending
}

function fileIdentity(stats: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
}

type CodevalancheRuntimePackAuthenticodeProbe = {
  readCodevalancheProcessSupervisorAuthenticodeIdentity(path: string): CodevalancheRuntimePackPublisherIdentity
  readCodevalancheProcessSupervisorAuthenticodeIdentityAsync(path: string): Promise<CodevalancheRuntimePackPublisherIdentity>
}

function defaultReadPublisherIdentity(entrypointPath: string): CodevalancheRuntimePackPublisherIdentity | null {
  const authenticode = require("../desktop/codevalancheDesktopAuthenticodeIdentity.cjs") as CodevalancheRuntimePackAuthenticodeProbe
  return authenticode.readCodevalancheProcessSupervisorAuthenticodeIdentity(entrypointPath)
}

/** The same probe as `defaultReadPublisherIdentity`, as a child process the loop does not wait on. */
function defaultReadPublisherIdentityAsync(entrypointPath: string): Promise<CodevalancheRuntimePackPublisherIdentity | null> {
  const authenticode = require("../desktop/codevalancheDesktopAuthenticodeIdentity.cjs") as CodevalancheRuntimePackAuthenticodeProbe
  return authenticode.readCodevalancheProcessSupervisorAuthenticodeIdentityAsync(entrypointPath)
}

function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex")
}

function hashRegularFileWithIdentityFence(filePath: string): { sha256: string; identity: string } {
  const handle = openSync(/*turbopackIgnore: true*/ filePath, "r")
  try {
    const before = fstatSync(handle, { bigint: true })
    if (!before.isFile()) throw new Error("not_regular_file")
    const hash = crypto.createHash("sha256")
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let position = 0
    while (position < Number(before.size)) {
      const bytesRead = readSync(handle, buffer, 0, Math.min(buffer.length, Number(before.size) - position), position)
      if (bytesRead <= 0) throw new Error("unexpected_eof")
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    const after = fstatSync(handle, { bigint: true })
    if (
      before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs
    ) throw new Error("identity_changed")
    return { sha256: hash.digest("hex"), identity: fileIdentity(after) } // Lot G — G2 (REL-13)
  } finally {
    closeSync(handle)
  }
}

/** #167: `hashRegularFileWithIdentityFence` in asynchronous reads: the same chunks, the same fence. */
async function hashRegularFileWithIdentityFenceAsync(filePath: string): Promise<{ sha256: string; identity: string }> {
  const handle = await open(/*turbopackIgnore: true*/ filePath, "r")
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile()) throw new Error("not_regular_file")
    const hash = crypto.createHash("sha256")
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let position = 0
    while (position < Number(before.size)) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(before.size) - position), position)
      if (bytesRead <= 0) throw new Error("unexpected_eof")
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (fileIdentity(before) !== fileIdentity(after)) throw new Error("identity_changed")
    return { sha256: hash.digest("hex"), identity: fileIdentity(after) }
  } finally {
    await handle.close()
  }
}

export function listCodevalancheRuntimePacks(overrides?: {
  readonly packsDir?: string
  readonly pinnedKeyPath?: string
  readonly payloadRoots?: Readonly<Record<string, string>>
  readonly stateRoot?: string
}): readonly CodevalancheRuntimePackResolution[] {
  const packsDir = overrides?.packsDir ?? PACKS_DIR()
  const pinnedKeyPath = overrides?.pinnedKeyPath ?? PINNED_KEY()
  const payloadRoots = overrides?.payloadRoots ?? VENDORED_PAYLOAD_ROOTS
  let pinnedKey: string
  try {
    pinnedKey = readFileSync(/*turbopackIgnore: true*/ pinnedKeyPath, "utf8")
  } catch {
    return []
  }
  // CV-020: the shipped key file can only name the compiled key. An explicit
  // `pinnedKeyPath` is a caller's (test's) own anchor, never runtime config.
  if (overrides?.pinnedKeyPath === undefined) {
    const compiled = narrowCodevalancheRuntimePackSigningKeyPem(pinnedKey)
    if (!compiled) return []
    pinnedKey = compiled
  }
  let names: string[] = []
  try {
    names = readdirSync(/*turbopackIgnore: true*/ packsDir).filter((name) => name.endsWith(".codevalanche-runtime-pack.json"))
  } catch {
    return []
  }
  const resolutions: CodevalancheRuntimePackResolution[] = []
  for (const name of names) {
    let descriptorText: string
    try {
      descriptorText = readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ packsDir, name), "utf8")
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(descriptorText)
    } catch {
      continue
    }
    const descriptor = readCodevalancheRuntimePackDescriptor(parsed)
    if (!descriptor) continue
    if (ON_DEMAND_RUNTIME_PACK_SOURCES.some((source) => source.packId === descriptor.packId)) {
      const active = resolveCodevalancheRuntimePackById(descriptor.packId, {
        stateRoot: overrides?.stateRoot,
        runtimePacksRoot: packsDir,
      })
      if (active) resolutions.push(active)
      continue
    }
    let signature: string
    try {
      signature = readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ packsDir, `${name}.sig`), "utf8")
    } catch {
      continue
    }
    if (!verifyCodevalancheRuntimePackSignature(descriptorText, signature, pinnedKey)) continue
    const payloadRoot = payloadRoots[descriptor.packId]
    if (!payloadRoot) continue
    const entrypointPath = path.join(/*turbopackIgnore: true*/ payloadRoot, descriptor.entrypoint)
    if (!existsSync(/*turbopackIgnore: true*/ entrypointPath)) continue
    resolutions.push({ descriptor, payloadRoot, entrypointPath })
  }
  return resolutions.sort((left, right) => left.descriptor.packId.localeCompare(right.descriptor.packId))
}

/**
 * The one question the bus answers: who serves this operation? First verified
 * pack that declares it wins; ties are alphabetical and today impossible —
 * one pack per operation is the shipped shape.
 */
export function resolveCodevalancheRuntimePackForOperation(
  operation: CodevalancheRuntimePackOperation,
  overrides?: Parameters<typeof listCodevalancheRuntimePacks>[0],
): CodevalancheRuntimePackResolution | null {
  return listCodevalancheRuntimePacks(overrides)
    .find((candidate) => candidate.descriptor.operations.includes(operation)) ?? null
}
