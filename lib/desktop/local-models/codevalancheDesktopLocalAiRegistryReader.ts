import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

import {
  CODEVALANCHE_MODEL_REGISTRY_BLOBS_ALGO_DIR,
  CODEVALANCHE_MODEL_REGISTRY_BLOBS_DIR,
  CODEVALANCHE_MODEL_REGISTRY_INSTALLATIONS_DIR,
  readCodevalancheModelInstallationRecord,
  type CodevalancheModelInstallationRecord,
} from "../codevalancheDesktopModelPackageV2.ts"
import { classifyCodevalancheModelSelection } from "../../ai/codevalancheProviderContracts.ts"
import { resolveCodevalancheManagedLocalEnginePaths } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import { invalidateCodevalancheLocalAiStatusReadCache } from "./codevalancheDesktopLocalAiStatusReadCache.ts"

/**
 * The TypeScript READER of the model installation registry (F1,
 * WO-LOCAL-RUNTIME-BUS). Rust (codevalanche-engine-control registry.rs) is the
 * writer; nothing in this module — or anywhere in lib/ — writes a record.
 *
 * Reading is from disk, SYNCHRONOUSLY, on purpose:
 *   - the chokepoints this feeds (artifact path, context size, GPU layers)
 *     are synchronous today, and making the whole loader chain async for a
 *     directory of few-hundred-byte files would be refactor for its own sake;
 *   - the loader must resolve an installed model before any engine process
 *     exists — exactly when no control-plane HTTP surface is up;
 *   - records are immutable once written (the writer replaces by rename), so
 *     a read races nothing.
 *
 * A short TTL cache bounds the cost on hot paths. It is a freshness trade the
 * UI already makes elsewhere (availability TTL); registry mutations happen at
 * human speed (imports, removals), and 2 seconds of staleness cannot invent
 * or lose bytes — the artifact stat below re-verifies at every fresh read.
 */

export type CodevalancheLocalAiInstalledRecord = {
  readonly record: CodevalancheModelInstallationRecord
  /** Absolute path of the artifact the record vouches for. */
  readonly artifactPath: string
}

const REGISTRY_READ_TTL_MS = 2000

type RegistryCacheEntry = {
  readonly readAtMs: number
  readonly records: readonly CodevalancheLocalAiInstalledRecord[]
}

const registryCache = new Map<string, RegistryCacheEntry>()

function resolveRecordArtifactPath(storeRoot: string, record: CodevalancheModelInstallationRecord): string {
  if (record.artifact.kind === "blob") {
    return path.join(/*turbopackIgnore: true*/ storeRoot, CODEVALANCHE_MODEL_REGISTRY_BLOBS_DIR, CODEVALANCHE_MODEL_REGISTRY_BLOBS_ALGO_DIR, record.artifact.digest, record.artifact.fileName)
  }
  return path.join(/*turbopackIgnore: true*/ storeRoot, record.artifact.directoryName, record.artifact.fileName)
}

/**
 * Every valid installation whose bytes are actually present at the recorded
 * size. A record without its artifact (or at the wrong size) is simply not
 * listed: "installed" is a claim about bytes, and the registry's repair story
 * (Rust-side) is where a stranded record becomes a user-facing state.
 */
export function listCodevalancheLocalAiInstalledRecords(
  storeRootOverride?: string,
): readonly CodevalancheLocalAiInstalledRecord[] {
  const storeRoot = storeRootOverride ?? resolveCodevalancheManagedLocalEnginePaths().modelStoreRoot
  const cached = registryCache.get(storeRoot)
  if (cached && Date.now() - cached.readAtMs < REGISTRY_READ_TTL_MS) return cached.records

  const installationsDir = path.join(/*turbopackIgnore: true*/ storeRoot, CODEVALANCHE_MODEL_REGISTRY_INSTALLATIONS_DIR)
  let names: string[] = []
  try {
    names = readdirSync(/*turbopackIgnore: true*/ installationsDir).filter((name) => name.endsWith(".json"))
  } catch {
    names = []
  }
  const records: CodevalancheLocalAiInstalledRecord[] = []
  for (const name of names) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ installationsDir, name), "utf8"))
    } catch {
      continue
    }
    const record = readCodevalancheModelInstallationRecord(parsed)
    if (!record) continue
    const artifactPath = resolveRecordArtifactPath(storeRoot, record)
    let size = -1
    try {
      const stats = statSync(/*turbopackIgnore: true*/ artifactPath)
      if (stats.isFile()) size = stats.size
    } catch {
      size = -1
    }
    if (size !== record.sizeBytes) continue
    records.push({ record, artifactPath })
  }
  records.sort((left, right) => left.record.tag.localeCompare(right.record.tag))
  registryCache.set(storeRoot, { readAtMs: Date.now(), records })
  return records
}

/** Drops the TTL cache — for tests and for surfaces that just mutated the registry. */
export function invalidateCodevalancheLocalAiRegistryReaderCache(): void {
  registryCache.clear()
  invalidateCodevalancheLocalAiStatusReadCache()
}

/**
 * Resolves one installation by tag. Accepts the bare tag or the qualified
 * `creator-local:<tag>` — the two spellings the routing layer already uses for
 * catalog models, so a registry model is addressed exactly like any other.
 * Qualification is read through the SANCTIONED classifier, not a hand-rolled
 * prefix slice: the parser ledger exists because two spellings of "split a
 * model id" is how a foreign provider's model gets re-homed.
 */
export function findCodevalancheLocalAiInstalledRecordByTag(
  modelTag: string,
  storeRootOverride?: string,
): CodevalancheLocalAiInstalledRecord | null {
  const selection = classifyCodevalancheModelSelection(modelTag)
  let bare: string
  if (selection.kind === "qualified") {
    // A qualified id addresses the registry ONLY when it names creator-local;
    // a foreign provider's model must not resolve here (the no-re-homing law
    // the catalog lookup already enforces, characterization-pinned).
    if (selection.driverId !== "creator-local") return null
    bare = selection.modelId
  } else if (selection.kind === "unqualified") {
    bare = selection.raw
  } else {
    return null
  }
  if (!bare) return null
  const records = listCodevalancheLocalAiInstalledRecords(storeRootOverride)
  return records.find((candidate) => candidate.record.tag === bare) ?? null
}
