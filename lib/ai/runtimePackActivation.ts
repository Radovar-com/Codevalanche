import crypto from "node:crypto"
import { Effect } from "effect"
import { CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT, writePointer, readCodevalancheRuntimePackActivePointer, verifyCodevalancheRuntimePackSignature, type CodevalancheRuntimePackActivePointer } from "./runtimePackPointers.ts"
export { readCodevalancheRuntimePackActivePointer, verifyCodevalancheRuntimePackSignature, type CodevalancheRuntimePackActivePointer } from "./runtimePackPointers.ts"
import { readFileSync, existsSync, lstatSync, realpathSync } from "node:fs"
import { moveEntry, writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import { readCodevalancheBackgroundProcess } from "../desktop/platform/codevalancheBackgroundProcess.ts"
import path from "node:path"
import { packFlights, packFlightId } from "./runtimePackFlight.ts"
import { isWithin, removeOwnedRuntimePackTree } from "./runtimePackFilesystem.ts"
import { narrowCodevalancheHarnessManifestTrustedKeyPems, narrowCodevalancheRuntimePackSigningKeyPem } from "../desktop/codevalancheDesktopTrustAnchors.ts"
export { garbageCollectCodevalancheRuntimePacks } from "./runtimePackGc.ts"
import { acceptCodevalancheHarnessManifest, parseCodevalancheHarnessManifestTrustedKeys, resolveCodevalancheHarnessCodexPackSource, CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE, type CodevalancheHarnessManifestEnvelope } from "../desktop/codevalancheDesktopHarnessManifest.ts"

import {
  isCodevalancheRuntimePackId,
  readCodevalancheRuntimePackDescriptor,
  verifyCodevalancheRuntimePackPayload,
  type CodevalancheRuntimePackDescriptor,
} from "./runtimePackDescriptor.ts"
import { getEnvironment } from "../config/environment.ts"

/**
 * Runtime pack ACTIVATION (F6, WO-LOCAL-RUNTIME-BUS): signature, anti-rollback,
 * A/B pointer with last-known-good, canary-gated commit.
 *
 * WHY node:crypto AND NOT A RUST CRATE, stated plainly: signature verification
 * is the one place a new third-party cryptography dependency would enter the
 * build, and adding one is a supply-chain decision the owner reviews
 * explicitly — precisely the class of flip the no-invented-owner-decisions law
 * exists for. node's ed25519 is already inside the trusted platform. The Rust
 * port is named in the WO as an R-series item awaiting that review.
 *
 * THE TRUST CHAIN. Pack #1 (vendored llama.cpp) arrives inside Codevalanche's own
 * signed installer — its signature here is belt-and-suspenders. The moment a
 * pack arrives OUT-OF-BAND (F6's whole point), this module is the door:
 *   1. the descriptor bytes must verify against the PINNED public key;
 *   2. every payload digest must match the bytes on disk;
 *   3. the pack revision must be MONOTONIC (anti-rollback) — re-activating
 *      the same revision is allowed only for the identical descriptor;
 *   4. the previous activation survives as last-known-good until the canary
 *      says the new one actually serves.
 *
 * State lives under the caller-supplied root (userData in the product):
 *   runtime-packs/active-<packId>.json      — the live pointer
 *   runtime-packs/previous-<packId>.json    — last-known-good
 * Pointer writes are temp+rename; a crash between steps leaves either the old
 * pointer or the new one, never a half-written third thing.
 */

export type CodevalancheRuntimePackActivationRefusal =
  | "signature_invalid"
  | "descriptor_invalid"
  | "payload_invalid"
  | "rollback_refused"
  | "canary_failed"
  | "canary_timed_out"
  | "archive_invalid"
  | "download_failed"
  | "extraction_failed"
  | "publisher_invalid"
  | "runtime_pack_busy"

export type CodevalancheRuntimePackActivationOutcome =
  | { readonly ok: true; readonly descriptor: CodevalancheRuntimePackDescriptor; readonly payloadRoot: string }
  | { readonly ok: false; readonly code: CodevalancheRuntimePackActivationRefusal; readonly detail: string }

/**
 * Live bug #36 (10 Oct 2026): the one step a running CLI must not overlap is the
 * pointer swap. The download, the verification, the extraction and the canary
 * run before it, outside any update gate, so a run is never held behind a
 * download; the caller's lease wraps only `swap`. A lease that refuses answers
 * with a refusal instead of calling `swap`.
 */
export type CodevalancheRuntimePackActivationLease = (
  swap: () => Promise<CodevalancheRuntimePackActivationOutcome>,
) => Promise<CodevalancheRuntimePackActivationOutcome>

const unleased: CodevalancheRuntimePackActivationLease = async (swap) => await swap()

export async function activateCodevalancheRuntimePack(input: {
  readonly descriptorText: string
  readonly signatureBase64: string
  readonly publicKeyPem: string
  readonly payloadRoot: string
  readonly stateRoot: string
  /**
   * The CANARY: asked to prove the newly-activated pack actually serves
   * (health probe, version read — the caller knows its engine). Refusal or
   * throw restores last-known-good and reports canary_failed. Absent means
   * "activate without proof", which is only acceptable for the vendored pack
   * during bootstrap — say so at the call site.
   */
  readonly canary?: (descriptor: CodevalancheRuntimePackDescriptor, payloadRoot: string) => Promise<boolean>
  readonly withActivation?: CodevalancheRuntimePackActivationLease
}): Promise<CodevalancheRuntimePackActivationOutcome> {
  if (!verifyCodevalancheRuntimePackSignature(input.descriptorText, input.signatureBase64, input.publicKeyPem)) {
    return { ok: false, code: "signature_invalid", detail: "The descriptor's signature does not verify against the pinned Codevalanche pack key." }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(input.descriptorText)
  } catch {
    return { ok: false, code: "descriptor_invalid", detail: "The signed descriptor is not JSON." }
  }
  const descriptor = readCodevalancheRuntimePackDescriptor(parsed)
  if (!descriptor) {
    return { ok: false, code: "descriptor_invalid", detail: "The signed descriptor does not satisfy the strict reader." }
  }
  const payloadVerdict = await verifyCodevalancheRuntimePackPayload(descriptor, input.payloadRoot)
  if (!payloadVerdict.ok) {
    return {
      ok: false,
      code: "payload_invalid",
      detail: `Payload file ${payloadVerdict.file}: ${payloadVerdict.reason}.`,
    }
  }

  return await promoteVerifiedCodevalancheRuntimePack({
    descriptor,
    descriptorText: input.descriptorText,
    payloadRoot: input.payloadRoot,
    stateRoot: input.stateRoot,
    canary: input.canary,
    ...(input.withActivation ? { withActivation: input.withActivation } : {}),
  })
}

async function promoteVerifiedCodevalancheRuntimePack(input: {
  readonly descriptor: CodevalancheRuntimePackDescriptor
  readonly descriptorText: string
  readonly payloadRoot: string
  readonly stateRoot: string
  readonly canary?: (descriptor: CodevalancheRuntimePackDescriptor, payloadRoot: string) => Promise<boolean>
  readonly beforePromote?: () => void
  readonly withActivation?: CodevalancheRuntimePackActivationLease
}): Promise<CodevalancheRuntimePackActivationOutcome> {
  const { descriptor } = input
  const active = readCodevalancheRuntimePackActivePointer(input.stateRoot, descriptor.packId)
  const descriptorSha256 = crypto.createHash("sha256")
    .update(JSON.stringify(descriptor))
    .digest("hex")
  if (active) {
    if (descriptor.packRevision < active.packRevision) {
      return {
        ok: false,
        code: "rollback_refused",
        detail: `Active revision is ${active.packRevision}; a signed downgrade to ${descriptor.packRevision} is still a downgrade. ` +
          "Rolling back is an explicit operation (rollbackCodevalancheRuntimePack), never a re-activation.",
      }
    }
    if (descriptor.packRevision === active.packRevision && descriptorSha256 !== active.descriptorSha256) {
      return {
        ok: false,
        code: "rollback_refused",
        detail: "A DIFFERENT descriptor with the same revision is a fork, not an update; revisions are monotonic.",
      }
    }
  }

  const candidate: CodevalancheRuntimePackActivePointer = {
    format: CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT,
    packId: descriptor.packId,
    packRevision: descriptor.packRevision,
    descriptorSha256,
    payloadRoot: input.payloadRoot,
    activatedAt: new Date().toISOString(),
    descriptor,
  }

  if (input.canary) {
    let healthy = false
    let detail = "the canary probe answered false"
    try {
      healthy = await input.canary(descriptor, input.payloadRoot)
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
    }
    if (!healthy) {
      return { ok: false, code: "canary_failed", detail: `Candidate was not promoted: ${detail}` }
    }
  }
  const rechecked = await verifyCodevalancheRuntimePackPayload(descriptor, input.payloadRoot)
  if (!rechecked.ok) return { ok: false, code: "payload_invalid", detail: "The candidate payload changed while proving its protocol." }

  // Canary-before-promote: a concurrent resolver can observe only the current
  // active pack while the candidate proves itself. After proof, the outgoing
  // activation becomes last-known-good and the tiny active pointer is swapped.
  return await (input.withActivation ?? unleased)(async () => {
    input.beforePromote?.()
    if (active) writePointer(input.stateRoot, descriptor.packId, "previous", active)
    writePointer(input.stateRoot, descriptor.packId, "active", candidate)
    return { ok: true, descriptor, payloadRoot: input.payloadRoot }
  })
}

type OnDemandRuntimePackSource = {
  readonly format: "codevalanche-runtime-pack-source/v1"
  readonly packId: string
  readonly descriptorFile: string
  readonly descriptorSha256: string
  readonly archive: {
    readonly file: string
    readonly format: "tgz" | "zip"
    readonly payloadRoot: string
    readonly url: string
    readonly sizeBytes: number
    readonly sha256: string
    readonly sha512: string
  }
  readonly publisher:
    | {
        readonly kind: "authenticode+npm"
        readonly package: string
        readonly version: string
        readonly npmKeyId: string
        readonly npmSignature: string
        readonly npmPublicKeySpki: string
        readonly subjectSha256: string
        readonly thumbprintSha256: string
      }
    | {
        readonly kind: "codevalanche-ed25519+github"
      }
}

type RuntimePackDownloadOutcome =
  | { readonly kind: "published"; readonly path: string; readonly sha256: string; readonly bytes: number; readonly resumed: boolean }
  | { readonly kind: string; readonly [key: string]: unknown }

// Only these refusals blame the bytes; every other non-publication is the transfer's fault, and calling it
// archive_invalid hid a relay that never reached the archive (11 Oct 2026).
const RUNTIME_PACK_ARCHIVE_FAULT_CODES = new Set(["digest_mismatch", "size_declaration_mismatch", "oversize_body", "staging_artifact_invalid"])
const runtimePackCodeToken = (value: unknown, fallback: string): string =>
  typeof value === "string" && /^[a-z_]{1,64}$/.test(value) ? value : fallback

/**
 * The archive extractor to spawn. On Windows this is always the system bsdtar
 * (`%SystemRoot%\\System32\\tar.exe`), never whatever `tar` happens to resolve
 * to on PATH: a machine with Git's `usr\\bin` ahead of System32 resolves GNU tar,
 * which reads `C:\\...` as a remote host ("Cannot connect to C: resolve failed")
 * and the runtime pack install fails with an opaque extraction error. Elsewhere
 * `tar` from PATH is the platform archiver and stays as it was.
 */
export function resolveRuntimePackArchiveExtractor(env: NodeJS.ProcessEnv = getEnvironment(), platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return "tar"
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.systemroot || "C:\\Windows"
  return path.win32.join(systemRoot, "System32", "tar.exe")
}
const busyOutcome = (): CodevalancheRuntimePackActivationOutcome => ({ ok: false, code: "runtime_pack_busy", detail: "Another runtime-pack operation is in progress." })

export async function installCodevalancheOnDemandRuntimePack(
  input: Parameters<typeof installRuntimePackUnlocked>[0],
  dependencies: Parameters<typeof installRuntimePackUnlocked>[1] = {},
): Promise<CodevalancheRuntimePackActivationOutcome> {
  const key = packFlightId(input.stateRoot, input.source.packId)
  if (packFlights.has(key)) return busyOutcome()
  packFlights.add(key)
  return await Effect.runPromise(Effect.scoped(Effect.acquireRelease(Effect.succeed(key),
    key => Effect.sync(() => { packFlights.delete(key) })).pipe(Effect.flatMap(() => installRuntimePackUnlocked(input, dependencies)))))
}

type PreparedRuntimePack = { readonly descriptor: CodevalancheRuntimePackDescriptor; readonly destinationPath: string; readonly extractionParent: string }
const packPromise = <T>(tryPromise: () => Promise<T>) => Effect.tryPromise({ try: tryPromise, catch: error => error })

function installRuntimePackUnlocked(input: Parameters<typeof prepareRuntimePack>[0], dependencies: NonNullable<Parameters<typeof prepareRuntimePack>[1]>) {
  return Effect.gen(function*() {
    const prepared = yield* packPromise(() => prepareRuntimePack(input, dependencies))
    if ("ok" in prepared) return prepared
    const extractionRoot = yield* packPromise(async () => { const { mkdtemp } = await import("node:fs/promises"); return await mkdtemp(/*turbopackIgnore: true*/ path.join(prepared.extractionParent, `${prepared.descriptor.packId}-`)) })
    const extractedPayloadRoot = path.resolve(extractionRoot, input.source.archive.payloadRoot)
    if (!isWithin(input.workingRoot, extractionRoot) || !isWithin(extractionRoot, extractedPayloadRoot)
      || realpathSync.native(/*turbopackIgnore: true*/ extractionRoot) !== path.resolve(extractionRoot)) return { ok: false, code: "extraction_failed", detail: "The extraction destination escapes its working root." } as const
    const materialized = yield* Effect.scoped(Effect.acquireRelease(
      Effect.succeed(extractionRoot),
      root => Effect.sync(() => removeOwnedRuntimePackTree(root, prepared.extractionParent)),
    ).pipe(Effect.flatMap(root => packPromise(() => materializeRuntimePack(input, dependencies, prepared, root)))))
    if ("ok" in materialized) return materialized
    const withActivation = input.withActivation ? { withActivation: input.withActivation } : {}
    if (input.source.publisher.kind === "codevalanche-ed25519+github") return yield* packPromise(() => activateCodevalancheRuntimePack({
      descriptorText: input.descriptorText, signatureBase64: input.descriptorSignature!, publicKeyPem: input.publicKeyPem!,
      payloadRoot: materialized.payloadRoot, stateRoot: input.stateRoot, canary: input.canary, ...withActivation,
    }))
    return yield* packPromise(() => promoteVerifiedCodevalancheRuntimePack({
      descriptor: prepared.descriptor, descriptorText: input.descriptorText, payloadRoot: materialized.payloadRoot,
      stateRoot: input.stateRoot, canary: input.canary, ...withActivation,
      ...(input.manifestEnvelope ? { beforePromote: () => writeRuntimePackManifestAnchor(materialized.payloadRoot, input.manifestEnvelope!) } : {}),
    }))
  })
}

async function prepareRuntimePack(
  input: {
    readonly source: OnDemandRuntimePackSource
    readonly descriptorText: string
    readonly descriptorSignature?: string
    readonly publicKeyPem?: string
    readonly stateRoot: string
    readonly workingRoot: string
    readonly canary?: (descriptor: CodevalancheRuntimePackDescriptor, payloadRoot: string) => Promise<boolean>
    readonly manifestEnvelope?: CodevalancheHarnessManifestEnvelope
    readonly resourcesPath?: string
    readonly appVersion?: string
    readonly withActivation?: CodevalancheRuntimePackActivationLease
  },
  dependencies: {
    readonly downloadArchive?: (request: {
      readonly url: string
      readonly expectedSizeBytes: number
      readonly expectedSha512: string
      readonly stagingDir: string
      readonly destinationPath: string
    }) => Promise<RuntimePackDownloadOutcome>
    readonly extractArchive?: (archivePath: string, extractionRoot: string, members: readonly string[]) => Promise<void>
    readonly readPublisherIdentity?: (entrypointPath: string) => {
      readonly status: string
      readonly subjectSha256: string | null
      readonly thumbprintSha256: string | null
    }
    readonly verifyNpmSignature?: (source: OnDemandRuntimePackSource) => boolean
  } = {},
): Promise<CodevalancheRuntimePackActivationOutcome | PreparedRuntimePack> {
  const source = input.source
  if (!isCodevalancheRuntimePackId(source.packId) || !path.isAbsolute(input.stateRoot) || !path.isAbsolute(input.workingRoot)
    || !source.archive.file || source.archive.file.includes("/") || source.archive.file.includes("\\") || source.archive.file.includes(":") || source.archive.file === "." || source.archive.file === ".."
    || source.archive.payloadRoot.includes("\\") || source.archive.payloadRoot.includes(":") || path.posix.isAbsolute(source.archive.payloadRoot)
    || source.archive.payloadRoot.split("/").some(part => part === ".." || part === ".")) return { ok: false, code: "archive_invalid", detail: "The runtime-pack destinations are outside their approved roots." }
  if (source.packId === "codex-cli-win32-x64") {
    const { listCodevalancheRuntimePackSources } = await import("./runtimePackRegistry.ts")
    let approved = listCodevalancheRuntimePackSources().find(row => row.packId === source.packId) ?? null
    if (input.manifestEnvelope) {
      try {
        const keyPath = path.join(input.resourcesPath ?? "", "runtime-packs", CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE)
        if (!path.isAbsolute(keyPath) || lstatSync(/*turbopackIgnore: true*/ keyPath).isSymbolicLink() || realpathSync.native(/*turbopackIgnore: true*/ keyPath) !== path.resolve(keyPath)) throw new Error("manifest_key_invalid")
        // CV-020: the file can only NARROW the compiled anchors, never add to them.
        const trustedKeyPems = narrowCodevalancheHarnessManifestTrustedKeyPems(parseCodevalancheHarnessManifestTrustedKeys(readFileSync(/*turbopackIgnore: true*/ keyPath, "utf8")).map(key => key.publicKeyPem))
        const accepted = acceptCodevalancheHarnessManifest(null, input.manifestEnvelope, { now: Date.now(), appVersion: input.appVersion ?? "", minRevision: 1, trustedKeyPems })
        if (!accepted.ok || accepted.eligibility?.[source.packId]?.code || !accepted.manifest?.codexPack) return { ok: false, code: "signature_invalid", detail: accepted.code ?? "The signed recommendation cannot activate this pack." }
        approved = resolveCodevalancheHarnessCodexPackSource(accepted.manifest.codexPack)
        if (accepted.manifest.codexPack.descriptor !== input.descriptorText) approved = null
      } catch { return { ok: false, code: "signature_invalid", detail: "The runtime-pack recommendation signature is unavailable or invalid." } }
    }
    if (!approved || JSON.stringify(source) !== JSON.stringify(approved)) return { ok: false, code: "descriptor_invalid", detail: "The Codex source differs from its compiled or signed authority." }
    if (!input.canary) return { ok: false, code: "canary_failed", detail: "Codex activation requires a disposable-home protocol canary." }
  }
  const normalizedDescriptorText = input.manifestEnvelope ? input.descriptorText : input.descriptorText.replace(/\r\n/g, "\n")
  const descriptorSha256 = crypto.createHash("sha256").update(normalizedDescriptorText).digest("hex")
  if (source.format !== "codevalanche-runtime-pack-source/v1"
      || source.descriptorSha256 !== descriptorSha256) {
    return { ok: false, code: "descriptor_invalid", detail: "The source registry does not bind these descriptor bytes." }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(input.descriptorText)
  } catch {
    return { ok: false, code: "descriptor_invalid", detail: "The runtime-pack descriptor is not JSON." }
  }
  const descriptor = readCodevalancheRuntimePackDescriptor(parsed)
  if (!descriptor || descriptor.packId !== source.packId) {
    return { ok: false, code: "descriptor_invalid", detail: "The source and payload manifest name different packs." }
  }
  if (source.publisher.kind === "authenticode+npm") {
    let npmSignatureValid = false
    try {
      const npmPublicKey = crypto.createPublicKey({
        key: Buffer.from(source.publisher.npmPublicKeySpki, "base64"),
        format: "der",
        type: "spki",
      })
      const signed = Buffer.from(
        `${source.publisher.package}@${source.publisher.version}:sha512-${source.archive.sha512}`,
        "utf8",
      )
      npmSignatureValid = dependencies.verifyNpmSignature ? dependencies.verifyNpmSignature(source) : crypto.verify(
        "sha256",
        signed,
        npmPublicKey,
        Buffer.from(source.publisher.npmSignature, "base64"),
      )
    } catch {
      npmSignatureValid = false
    }
    if (!npmSignatureValid) {
      return { ok: false, code: "publisher_invalid", detail: "The npm publisher signature does not verify against the pinned registry key." }
    }
  }

  const { mkdir, readFile } = await import("node:fs/promises")
  const downloadRoot = path.join(input.workingRoot, "runtime-pack-downloads", descriptor.packId)
  const stagingDir = path.join(downloadRoot, "staging")
  const destinationPath = path.join(downloadRoot, source.archive.file)
  if (!isWithin(input.workingRoot, downloadRoot) || !isWithin(downloadRoot, destinationPath)) return { ok: false, code: "archive_invalid", detail: "The archive destination escapes its working root." }
  await mkdir(/*turbopackIgnore: true*/ stagingDir, { recursive: true })
  if (realpathSync.native(/*turbopackIgnore: true*/ stagingDir) !== path.resolve(stagingDir)) return { ok: false, code: "archive_invalid", detail: "The archive staging root is not a direct directory." }
  let outcome: RuntimePackDownloadOutcome
  // The satellite only sees what the relay answered it; this is what the remote answered the relay,
  // so a refusal can say which side of the relay it started on. Codes only: no URL, path or message.
  let upstream = "none"
  try {
    const request = {
      url: source.archive.url,
      expectedSizeBytes: source.archive.sizeBytes,
      expectedSha512: source.archive.sha512,
      stagingDir,
      destinationPath,
    }
    if (dependencies.downloadArchive) {
      outcome = await dependencies.downloadArchive(request)
    } else {
      const [{ withCodevalancheRustDownloadRelay, resolveRelayFetch }, { runCodevalancheRustDownload }] = await Promise.all([
        import("../desktop/codevalancheDesktopRustDownloadRelay.ts"),
        import("../desktop/codevalancheDesktopRustDownloaderClient.ts"),
      ])
      // The relay's own default broker, observed and otherwise untouched.
      const relayFetch = resolveRelayFetch()
      outcome = await withCodevalancheRustDownloadRelay(source.archive.url, async (relayUrl) =>
        await runCodevalancheRustDownload({ ...request, url: relayUrl }), {
        fetchImpl: async (url, init) => {
          try {
            const response = await relayFetch(url, init)
            upstream = `${response.status}${response.headers.get("content-length") ? "" : "_no_length"}`
            return response
          } catch (error) {
            upstream = runtimePackCodeToken((error as { readonly code?: unknown } | null)?.code, "broker_error")
            throw error
          }
        },
      })
    }
  } catch (error) {
    return { ok: false, code: "download_failed", detail: error instanceof Error ? error.message : String(error) }
  }
  if (outcome.kind !== "published") {
    const kind = runtimePackCodeToken(outcome.kind, "unknown"), code = runtimePackCodeToken("code" in outcome ? outcome.code : undefined, "no_code")
    return { ok: false, code: RUNTIME_PACK_ARCHIVE_FAULT_CODES.has(code) ? "archive_invalid" : "download_failed", detail: `rust_${kind}_${code}_upstream_${upstream}` }
  }
  const published = outcome as Extract<RuntimePackDownloadOutcome, { readonly kind: "published" }>
  if (path.resolve(published.path) !== path.resolve(destinationPath)
      || published.bytes !== source.archive.sizeBytes
      || published.sha256 !== source.archive.sha256) {
    return { ok: false, code: "archive_invalid", detail: "The Rust publication receipt does not match the pinned archive." }
  }
  let archiveBytes: Buffer
  try {
    const archiveStat = lstatSync(/*turbopackIgnore: true*/ destinationPath, { bigint: true })
    if (!archiveStat.isFile() || archiveStat.isSymbolicLink() || archiveStat.size !== BigInt(source.archive.sizeBytes)
      || realpathSync.native(/*turbopackIgnore: true*/ destinationPath) !== path.resolve(destinationPath)) throw new Error("archive_size_mismatch")
    archiveBytes = await readFile(/*turbopackIgnore: true*/ destinationPath)
    const after = lstatSync(/*turbopackIgnore: true*/ destinationPath, { bigint: true })
    if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => archiveStat[key as keyof typeof archiveStat] !== after[key as keyof typeof after])) throw new Error("archive_identity_changed")
  } catch (error) {
    return { ok: false, code: "archive_invalid", detail: error instanceof Error ? error.message : String(error) }
  }
  if (crypto.createHash("sha256").update(archiveBytes).digest("hex") !== source.archive.sha256
      || crypto.createHash("sha512").update(archiveBytes).digest("base64") !== source.archive.sha512) {
    return { ok: false, code: "archive_invalid", detail: "The published archive failed the activation hash recheck." }
  }

  const extractionParent = path.join(input.workingRoot, "runtime-pack-extract")
  await mkdir(/*turbopackIgnore: true*/ extractionParent, { recursive: true })
  if (realpathSync.native(/*turbopackIgnore: true*/ extractionParent) !== path.resolve(extractionParent)) return { ok: false, code: "extraction_failed", detail: "The extraction destination escapes its working root." }
  return { descriptor, destinationPath, extractionParent }
}

async function materializeRuntimePack(input: Parameters<typeof prepareRuntimePack>[0], dependencies: NonNullable<Parameters<typeof prepareRuntimePack>[1]>,
  { descriptor, destinationPath }: PreparedRuntimePack, extractionRoot: string): Promise<CodevalancheRuntimePackActivationOutcome | { readonly payloadRoot: string }> {
  const { mkdir, rm } = await import("node:fs/promises"), source = input.source
  const extractedPayloadRoot = path.resolve(extractionRoot, source.archive.payloadRoot)
  const members = descriptor.payload.map((entry) =>
    path.posix.join(source.archive.payloadRoot, entry.file))
  try {
    if (dependencies.extractArchive) {
      await dependencies.extractArchive(destinationPath, extractionRoot, members)
    } else {
      try {
        await readCodevalancheBackgroundProcess(resolveRuntimePackArchiveExtractor(), ["-xf", destinationPath, "-C", extractionRoot, ...members], {
          encoding: "utf8",
        })
      } catch (error) {
        const extracted = error as { code?: string | number; stderr?: string }
        const stderr = extracted.stderr?.trim().slice(0, 400) ?? ""
        const spawnError = typeof extracted.code !== "number" && error instanceof Error ? error.message : ""
        const status = typeof extracted.code === "number" ? extracted.code : null
        throw new Error(`runtime_pack_archive_extract_failed:${[spawnError, stderr].filter(Boolean).join(" | ") || `status=${String(status)}`}`)
      }
    }
  } catch (error) {
    return { ok: false, code: "extraction_failed", detail: error instanceof Error ? error.message : String(error) }
  } finally {
    if (existsSync(/*turbopackIgnore: true*/ destinationPath) && !lstatSync(/*turbopackIgnore: true*/ destinationPath).isSymbolicLink()) await rm(/*turbopackIgnore: true*/ destinationPath, { force: true })
  }
  const payloadVerdict = await verifyCodevalancheRuntimePackPayload(descriptor, extractedPayloadRoot)
  if (!payloadVerdict.ok) {
    return { ok: false, code: "payload_invalid", detail: `Payload file ${payloadVerdict.file}: ${payloadVerdict.reason}.` }
  }

  if (source.publisher.kind === "authenticode+npm") {
    let identity
    try {
      if (dependencies.readPublisherIdentity) {
        identity = dependencies.readPublisherIdentity(path.join(extractedPayloadRoot, descriptor.entrypoint))
      } else {
        const authenticode = await import("../desktop/codevalancheDesktopAuthenticodeIdentity.cjs")
        identity = authenticode.readCodevalancheProcessSupervisorAuthenticodeIdentity(
          path.join(extractedPayloadRoot, descriptor.entrypoint),
        )
      }
    } catch {
      identity = null
    }
    if (!identity || identity.status !== "valid"
        || identity.subjectSha256 !== source.publisher.subjectSha256
        || identity.thumbprintSha256 !== source.publisher.thumbprintSha256) {
      return { ok: false, code: "publisher_invalid", detail: "The entrypoint publisher does not match the source registry." }
    }
  } else if (!input.descriptorSignature || !input.publicKeyPem
      || !verifyCodevalancheRuntimePackSignature(input.descriptorText, input.descriptorSignature, input.publicKeyPem)) {
    return { ok: false, code: "signature_invalid", detail: "The descriptor signature does not verify against the pinned pack key." }
  }

  const payloadParent = path.join(input.stateRoot, "runtime-packs", "payloads")
  const finalPayloadRoot = path.join(payloadParent, `${descriptor.packId}-r${descriptor.packRevision}`)
  if (!isWithin(input.stateRoot, payloadParent) || !isWithin(payloadParent, finalPayloadRoot)) return { ok: false, code: "payload_invalid", detail: "The payload destination escapes its state root." }
  await mkdir(/*turbopackIgnore: true*/ payloadParent, { recursive: true })
  if (realpathSync.native(/*turbopackIgnore: true*/ payloadParent) !== path.resolve(payloadParent)) return { ok: false, code: "payload_invalid", detail: "The payload parent is not a direct directory." }
  if (existsSync(/*turbopackIgnore: true*/ finalPayloadRoot)) {
    const existing = await verifyCodevalancheRuntimePackPayload(descriptor, finalPayloadRoot)
    if (!existing.ok) {
      return { ok: false, code: "payload_invalid", detail: "The existing inactive payload root is not the pinned pack." }
    }
  } else {
    await moveEntry(extractedPayloadRoot, finalPayloadRoot)
  }
  return { payloadRoot: finalPayloadRoot }
}

function writeRuntimePackManifestAnchor(payloadRoot: string, envelope: CodevalancheHarnessManifestEnvelope): void {
  for (const [suffix, bytes] of [[".manifest.json", envelope.bytes], [".manifest.json.sig", envelope.signature]] as const) {
    writeFileAtomicDurableSync(/*turbopackIgnore: true*/ `${payloadRoot}${suffix}`, bytes)
  }
}

export async function installCodevalancheOnDemandRuntimePackById(
  packId: string,
  input: {
    readonly resourcesPath: string
    readonly stateRoot: string
    readonly workingRoot: string
    readonly from?: "manifest" | "bundled"
    readonly appVersion?: string
    readonly withActivation?: CodevalancheRuntimePackActivationLease
  },
  dependencies: Parameters<typeof installCodevalancheOnDemandRuntimePack>[1] = {},
): Promise<CodevalancheRuntimePackActivationOutcome> {
  const { listCodevalancheRuntimePackSources } = await import("./runtimePackRegistry.ts")
  let source = listCodevalancheRuntimePackSources().find((candidate) => candidate.packId === packId)
  if (!source) {
    return { ok: false, code: "descriptor_invalid", detail: "No pinned on-demand source exists for this pack id." }
  }
  const runtimePacksRoot = path.join(input.resourcesPath, "runtime-packs")
  let descriptorText: string
  let descriptorSignature: string | undefined
  let publicKeyPem: string | undefined
  let manifestEnvelope: CodevalancheHarnessManifestEnvelope | undefined
  try {
    if (input.from === "manifest") {
      if (packId !== "codex-cli-win32-x64") return { ok: false, code: "descriptor_invalid", detail: "Only Codex has a signed manifest runtime-pack source." }
      const { createCodevalancheHarnessManifestStore } = await import("../desktop/codevalancheDesktopHarnessManifestStore.ts")
      const state = createCodevalancheHarnessManifestStore({ stateRoot: input.stateRoot, resourcesPath: input.resourcesPath, appVersion: input.appVersion ?? "" }).read()
      if (!state.canActivate || state.eligibility?.[packId]?.code || !state.manifest?.codexPack || !state.envelope) return { ok: false, code: "signature_invalid", detail: state.errorCode ?? state.eligibility?.[packId]?.code ?? "No current signed recommendation can activate this pack." }
      source = resolveCodevalancheHarnessCodexPackSource(state.manifest.codexPack) ?? undefined
      if (!source) return { ok: false, code: "descriptor_invalid", detail: "The signed Codex source is invalid." }
      descriptorText = state.manifest.codexPack.descriptor
      manifestEnvelope = state.envelope
    } else descriptorText = readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ runtimePacksRoot, source.descriptorFile), "utf8")
    if (source.publisher.kind === "codevalanche-ed25519+github") {
      descriptorSignature = readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ runtimePacksRoot, source.publisher.signatureFile), "utf8")
      // CV-020: only the compiled pack-signing key; a different file key verifies nothing.
      publicKeyPem = narrowCodevalancheRuntimePackSigningKeyPem(readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ runtimePacksRoot, "codevalanche-pack-signing-public.pem"), "utf8")) ?? undefined
      if (!publicKeyPem) throw new Error("runtime_pack_signing_key_not_compiled")
    }
  } catch {
    return { ok: false, code: "descriptor_invalid", detail: "The pinned runtime-pack metadata is unavailable." }
  }
  return await installCodevalancheOnDemandRuntimePack({
    source,
    descriptorText,
    ...(descriptorSignature ? { descriptorSignature } : {}),
    ...(publicKeyPem ? { publicKeyPem } : {}),
    stateRoot: input.stateRoot,
    workingRoot: input.workingRoot,
    resourcesPath: input.resourcesPath,
    appVersion: input.appVersion,
    ...(manifestEnvelope ? { manifestEnvelope } : {}),
    ...(input.withActivation ? { withActivation: input.withActivation } : {}),
    ...(packId === "codex-cli-win32-x64" ? { canary: async (descriptor: CodevalancheRuntimePackDescriptor, payloadRoot: string) => {
      const { canaryCodevalancheDesktopCodexRuntime } = await import("../desktop/codevalancheDesktopCodexRuntimeCanary.ts")
      return await canaryCodevalancheDesktopCodexRuntime({ descriptor, payloadRoot, stateRoot: input.stateRoot })
    } } : {}),
  }, dependencies)
}

/** Explicit, named rollback to last-known-good — the only sanctioned downgrade. */
export function rollbackCodevalancheRuntimePack(stateRoot: string, packId: string): CodevalancheRuntimePackActivePointer | null {
  const key = packFlightId(stateRoot, packId)
  if (packFlights.has(key)) return null
  packFlights.add(key)
  try { return rollbackRuntimePackUnlocked(stateRoot, packId) } finally { packFlights.delete(key) }
}

function rollbackRuntimePackUnlocked(stateRoot: string, packId: string): CodevalancheRuntimePackActivePointer | null {
  if (!isCodevalancheRuntimePackId(packId)) return null
  const previous = readCodevalancheRuntimePackActivePointer(stateRoot, packId, "previous")
  if (!previous) return null
  writePointer(stateRoot, packId, "active", previous)
  return previous
}

// Owner, 11 Oct 2026: no revert anywhere. The person-facing revert of the Codex
// pack (to the previous pack, or off to the bundled copy) is gone with its route
// action; a failed install still never replaces the working pack (canary before
// promote, above), and that is the only way back there is.
