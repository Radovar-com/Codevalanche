import { formatCodevalancheLocalModelDisplayName } from "./local-models/index.ts"
import {
  findCodevalancheDesktopLocalAiCatalogModel,
  type CodevalancheDesktopLocalAiCatalogModel,
} from "./codevalancheDesktopLocalAiCatalog.ts"
import {
  findCodevalancheDesktopLocalAiBrowseInstall,
  projectCodevalancheBrowseInstallAsCatalogModel,
  type CodevalancheDesktopLocalAiBrowseInstallSpec,
} from "./local-models/codevalancheDesktopLocalAiBrowseInstalls.ts"
import {
  findCodevalancheLocalAiInstalledRecordByTag,
  type CodevalancheLocalAiInstalledRecord,
} from "./local-models/codevalancheDesktopLocalAiRegistryReader.ts"

/**
 * ONE answer to "which local model does this tag name, and how do I run it" —
 * catalog first, registry second (F1, WO-LOCAL-RUNTIME-BUS).
 *
 * Before this module, six chokepoints answered that question by calling
 * `findCodevalancheDesktopLocalAiCatalogModel` and throwing "Unknown Codevalanche local
 * model." on a miss — which is precisely why a model whose id was not compiled
 * into the binary could not run. The chokepoints now resolve HERE. Catalog
 * precedence is deliberate and characterization-pinned: for every tag the
 * catalog knows, behavior is byte-identical to before this module existed.
 *
 * A registry record is PROJECTED into the catalog-model shape rather than
 * given its own parallel type, because every downstream resolver (context
 * size, GPU layers, llama-server plan, architecture gate) speaks that shape.
 * The projection is honest about what it is:
 *   - `downloadable: false` — the registry has the bytes; nothing may
 *     re-download over them;
 *   - an `agent` block is present (write-loop PERMISSION is universal since
 *     the LM-L owner ruling — imports are not second-class), with tiers set
 *     conservatively; Auto ordering is governed by probes (F5), not by these
 *     defaults;
 *   - context window comes from the GGUF header when the import read it, and
 *     stays unknown when the import did not publish that metadata.
 */

export type CodevalancheLocalRuntimeModelResolution = {
  readonly model: CodevalancheDesktopLocalAiCatalogModel
  readonly source: "catalog" | "registry" | "browse"
  /** Present only for registry resolutions. */
  readonly installation?: CodevalancheLocalAiInstalledRecord
  /** Present only for browse (discovery-install) resolutions. */
  readonly browseInstall?: CodevalancheDesktopLocalAiBrowseInstallSpec
}

export function projectCodevalancheLocalInstallationAsCatalogModel(
  installation: CodevalancheLocalAiInstalledRecord,
): CodevalancheDesktopLocalAiCatalogModel {
  const { record } = installation
  return {
    id: `registry-${record.installationId}`,
    providerId: "creator-local",
    tag: record.tag,
    architecture: record.architecture ?? undefined,
    modelId: record.modelId,
    label: formatCodevalancheLocalModelDisplayName(record.label),
    role: "fallback",
    roleLabel: "Imported model",
    category: "recommended",
    hardwareLabel: "Imported — measured on first run",
    contextLabel: record.contextWindowTokens
      ? `${Math.round(record.contextWindowTokens / 1024)}K context`
      : "Context read at load",
    approximateSizeLabel: formatApproximateSize(record.sizeBytes),
    downloadable: false,
    cloudOnly: false,
    agent: {
      toolLoopReliable: true,
      supportsCodeEdit: true,
      ...(record.contextWindowTokens ? { contextWindowTokens: record.contextWindowTokens }
        : { contextWindowUnknownReason: "metadata_absent" as const }),
      qualityTier: 2,
      speedTier: 3,
    },
    gguf: {
      repo: record.provenance.repo ?? "user-import",
      file: record.artifact.fileName,
      quant: "imported",
      sizeBytes: record.sizeBytes,
      gpuLayerCount: record.gpuLayerCount ?? undefined,
      sha256: record.sha256,
      license: {
        id: "user-imported",
        sourceRepo: record.provenance.repo ?? "user-import",
      },
    },
  }
}

/**
 * Catalog first, registry second. Null when neither claims the tag — the
 * caller's "Unknown Codevalanche local model." stays exactly as informative as it
 * was, it just stops being wrong about installed imports. Synchronous because
 * every chokepoint it replaces was synchronous; the registry reader carries
 * the disk-read story.
 */
export function resolveCodevalancheLocalRuntimeModel(
  modelTag: string,
): CodevalancheLocalRuntimeModelResolution | null {
  const catalogModel = findCodevalancheDesktopLocalAiCatalogModel(modelTag)
  if (catalogModel) return { model: catalogModel, source: "catalog" }
  const installation = findCodevalancheLocalAiInstalledRecordByTag(modelTag)
  if (installation) {
    return {
      model: projectCodevalancheLocalInstallationAsCatalogModel(installation),
      source: "registry",
      installation,
    }
  }
  // Discovery installs (LM Studio parity, 20260829): third and last, so a
  // catalog or registry claim on a tag always wins, byte-identically to the
  // pre-browse behavior for every tag those two sources know.
  const browseInstall = findCodevalancheDesktopLocalAiBrowseInstall(modelTag)
  if (!browseInstall) return null
  return {
    model: projectCodevalancheBrowseInstallAsCatalogModel(browseInstall),
    source: "browse",
    browseInstall,
  }
}

function formatApproximateSize(sizeBytes: number): string {
  const gigabytes = sizeBytes / 1024 ** 3
  if (gigabytes >= 1) return `About ${gigabytes.toFixed(1)}GB`
  return `About ${Math.max(1, Math.round(sizeBytes / 1024 ** 2))}MB`
}
