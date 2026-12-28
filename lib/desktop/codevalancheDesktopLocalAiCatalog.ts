import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS,
  findCodevalancheDesktopLocalAiUpstreamPointer,
  parseCodevalancheHuggingFaceLfsPointer,
  type CodevalancheDesktopLocalAiUpstreamPointerRecord,
} from "./local-models/codevalancheDesktopLocalAiCatalogUpstreamPointers.ts"
import type {
  CodevalancheDesktopLocalAiRole,
  CodevalancheDesktopLocalAiRoleDefaults,
} from "./codevalancheDesktopSettings.ts"
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { findCodevalancheDesktopLocalAiAdmissionRecord, isCodevalancheDesktopLocalAiAdmissionRecordAdmitted, type CodevalancheDesktopLocalAiAdmissionRecord } from "./local-models/codevalancheDesktopLocalAiAdmission.ts"
import type { CodevalancheDesktopLocalAiCatalogModelKvHeader } from "./codevalancheDesktopLocalAiCatalogKvHeaderContract.ts"
import {
  findCodevalancheDesktopLocalAiChatTemplateOverrideViolations,
  type CodevalancheDesktopLocalAiChatTemplateOverride,
  type CodevalancheDesktopLocalAiChatTemplateOverrideViolation,
} from "./local-models/index.ts"
import { findCodevalancheDesktopLocalAiCatalogSelfDescriptionViolations } from "./local-models/index.ts"

type CodevalancheDesktopLocalAiCatalogCategory = "recommended"

/**
 * Agent-loop capability flags, curated per model. A model WITHOUT this block
 * is excluded from Auto routing for agentic work — chat remains available.
 *
 * `toolLoopReliable && supportsCodeEdit` is the router's PERMISSION to drive
 * the write loop. Since Phase 7 Step 0, those flags are projected only from a
 * passing version-controlled admission record for the exact model bytes.
 * Artifact catalog presence alone keeps chat/download available and grants no
 * agent authority.
 */
type CodevalancheDesktopLocalAiAgentCapabilities = {
  readonly toolLoopReliable: boolean
  readonly supportsCodeEdit: boolean
  /** Declared metadata, never an estimated runtime capacity. */
  readonly contextWindowTokens?: number
  readonly contextWindowUnknownReason?: "metadata_absent"
  readonly qualityTier: 1 | 2 | 3 | 4 | 5
  readonly speedTier: 1 | 2 | 3 | 4 | 5
}

type CodevalancheDesktopLocalAiAgentQualification = { readonly format: "codevalanche-local-agentic-qualification/v2"; readonly decision: "admitted"; readonly record: CodevalancheDesktopLocalAiAdmissionRecord }

export type { CodevalancheDesktopLocalAiCatalogModelKvHeader } from "./codevalancheDesktopLocalAiCatalogKvHeaderContract.ts"

export type CodevalancheDesktopLocalAiCatalogModel = {
  readonly id: string
  readonly providerId: "creator-local"
  readonly tag: string
  readonly modelId: string
  readonly label: string
  /**
   * GGML architecture family of the GGUF (e.g. "qwen3moe", "gemma4"). The
   * managed engine compares this against the architectures its bundled
   * llama.cpp build can load; a model whose architecture is not yet
   * supported shows an honest "unlocks with a Codevalanche update" state instead
   * of a dead-end multi-GB download. Adding a future model (gemma5, …) is
   * catalog data only — no engine refactor.
   */
  readonly architecture?: string
  readonly role: CodevalancheDesktopLocalAiRole | "fallback"
  readonly roleLabel: string
  readonly category: CodevalancheDesktopLocalAiCatalogCategory
  readonly hardwareLabel: string
  readonly contextLabel: string
  readonly approximateSizeLabel: string
  readonly downloadable: boolean
  readonly cloudOnly: boolean
  readonly disposeUnsafe?: boolean
  /**
   * F3 (WO-LOCAL-RUNTIME-BUS): the model answers through a `<think>…</think>`
   * reasoning channel that downstream parsers must never see. This field is
   * what replaces the name-regex in the agent bridge for every model the
   * resolution layer knows — thinking-out-loud is a fact about a model, so it
   * is DECLARED per model, not inferred from its name. Registry installation
   * records carry the same field (codevalancheDesktopModelPackageV2.ts).
   */
  readonly emitsReasoningChannel?: boolean
  readonly agent?: CodevalancheDesktopLocalAiAgentCapabilities
  /** Frozen evidence that this model passed the owner-approved agentic bar. */
  readonly agentQualification?: CodevalancheDesktopLocalAiAgentQualification
  /**
   * The vendor-declared context window of this model's weights, published for
   * EVERY catalogued model — admitted or not.
   *
   * A FACT, NOT A PERMISSION, and that distinction is the whole reason this
   * field exists separately from `agent.contextWindowTokens`. The `agent` block
   * is stripped without a passing admission record because it carries the
   * authority to drive the write loop. A context window carries no authority:
   * it is a property of the weights, true whether or not anyone has run the
   * agentic drill. Keeping it inside the gated block meant a catalogued but
   * unadmitted model published `maxTokens: null`, and the picker could only say
   * `8K effective on this PC` with no idea what the model could hold — the gap
   * recorded as an honest limit in `WORKER-CODEX-LOCAL-TELEMETRY-20260902.md`.
   *
   * It is projected from the same candidate value `agent.contextWindowTokens`
   * is projected from, so an admitted model has one number, not two that can
   * drift apart.
   */
  readonly declaredContextWindowTokens?: number
  readonly gguf?: {
    readonly repo: string
    readonly file: string
    readonly quant: string
    readonly sizeBytes: number
    /** Exact transformer-block count read from the admitted GGUF metadata. */
    readonly gpuLayerCount?: number
    /**
     * The GGUF header figures that decide what one context token COSTS, read
     * from the installed artifact.
     *
     * WHY THEY LIVE HERE. The Rust autotune that fills the per-model context
     * table runs at sidecar start, before any artifact is opened, so it has only
     * what this catalog hands it. Until 2026-09-05 that was a size and a layer
     * count, and the planner charged every model a flat 1 MiB per context token
     * — measured against these three headers an over-estimate of 5x, 4x and 51x,
     * and the reason no model was ever planned above 8,192 tokens on a 62 GB
     * machine.
     *
     * Every field is what the header states, named after the header key, so one
     * can be checked against the other. Absent means the header did not carry
     * it; the planner then keeps its conservative flat reserve rather than a
     * plausible invention.
     */
    readonly kvHeader?: CodevalancheDesktopLocalAiCatalogModelKvHeader
    /**
     * SHA-256 of the exact GGUF artifact, read from the Hugging Face LFS
     * pointer at `https://huggingface.co/<repo>/raw/main/<file>` (a
     * few-hundred-byte text file — never the multi-GB artifact itself). The
     * Rust download and promotion authority verifies the downloaded bytes
     * against this value before an artifact is treated as installed.
     */
    readonly sha256: string
    readonly license: CodevalancheDesktopLocalAiCatalogModelLicense
    /**
     * The immutable upstream revision the artifact coordinates were resolved
     * against. Optional in the TYPE and required BY POLICY — the schema gate
     * below fails a shipped entry that omits it before the Rust authority can
     * admit the artifact.
     */
    readonly sourceRevision?: CodevalancheDesktopLocalAiCatalogModelSourceRevision
    /** Who produced this quantisation. Same optional-in-type/required-by-policy rule. */
    readonly quantProvenance?: CodevalancheDesktopLocalAiCatalogModelQuantProvenance
    /**
     * A chat template that replaces the one embedded in THESE bytes, bound to
     * `sha256` above (R16 / H-L10B-08). Present only where the GGUF's own
     * template cannot render the tools a harness sends.
     */
    readonly chatTemplateOverride?: CodevalancheDesktopLocalAiChatTemplateOverride
    /**
     * The vision adapter (`mmproj`) published at the repo root at the same
     * `sourceRevision`, downloaded beside the weights so the model can read
     * images (llama-server `--mmproj`). Digest-pinned like the weights.
     */
    readonly visionAdapter?: { readonly file: string; readonly sizeBytes: number; readonly sha256: string }
  }
}

/**
 * The upstream repo revision the artifact was resolved against.
 *
 * WHY THIS IS NOT REDUNDANT WITH `sha256`. The digest pins the BYTES; this pins
 * the SOURCE those bytes were taken from. Everything else in this catalog
 * addresses artifacts through `main`: the download URL, and the captured
 * register in codevalancheDesktopLocalAiCatalogUpstreamPointers.ts (which fetches
 * `raw/main/<file>`). `main` is a mutable ref — a repo owner can move it, and
 * every coordinate this catalog records would then silently name different
 * content, with only the digest left to notice. Recording the commit makes the
 * revision an auditable fact rather than "whatever main was that day".
 *
 * `commit` is the repo's `sha` from `https://huggingface.co/api/models/<repo>`
 * — the tip of `ref` at `capturedAt`. It is a claim about a moment, which is
 * why the moment is recorded next to it and not in a comment.
 */
type CodevalancheDesktopLocalAiCatalogModelSourceRevision = {
  /** Immutable Git commit of the GGUF repo. */
  readonly commit: string
  /** The mutable ref that commit was the tip of when it was read. */
  readonly ref: string
  /** ISO instant the revision was read from the Hugging Face API. */
  readonly capturedAt: string
}

/**
 * Who quantised the weights, which is a distinct trust question from who
 * trained them.
 *
 * A GGUF is a DERIVED artifact: someone took a base model's weights and
 * re-encoded them. For five of the seven entries here that someone is NOT the
 * base model's publisher — `unsloth` and `bartowski` are independent
 * re-packagers whose output the base model's authors never signed. The catalog
 * used to leave that fact implicit in the `repo` string, where nothing could
 * check it and no audit could enumerate it. `relationship` states it outright:
 * `third-party` means the bytes a user installs were produced by a party the
 * base-model licence does not vouch for.
 */
type CodevalancheDesktopLocalAiCatalogModelQuantProvenance = {
  /** Hugging Face namespace that published the quantised GGUF. */
  readonly producer: string
  /** The unquantised upstream, as the GGUF repo's own card declares via `base_model`. */
  readonly baseModel: string
  /** Whether `producer` is also the publisher of `baseModel`. */
  readonly relationship: "first-party" | "third-party"
}

/**
 * License of the GGUF's weights, as recorded on a Hugging Face model card.
 * `sourceRepo` is the repo whose `cardData.license` (or `license:` tag) was
 * read — usually the GGUF repo itself, but for GGUF repos that carry no
 * license tag of their own it is the upstream base-model repo the GGUF card
 * links to via `base_model` (see the DeepSeek-R1 distill entries below).
 * This is provenance for an npm run gate:mvp / manual audit, not a runtime
 * enforcement value.
 *
 * `id` is the card's SPDX-style `license:` tag and `link` is the card's
 * `license_link` — the document that actually governs the weights. They are
 * recorded separately because they disagree on real cards: both Gemma repos
 * below tag `apache-2.0` while linking Google's Gemma Terms, so `id` alone
 * would misstate the licence a user is accepting. Absent `link` means the
 * source card publishes no `license_link`, not that none was looked for.
 */
type CodevalancheDesktopLocalAiCatalogModelLicense = {
  readonly id: string
  readonly sourceRepo: string
  readonly link?: string
}

export type CodevalancheDesktopLocalAiCatalogSection = {
  readonly category: CodevalancheDesktopLocalAiCatalogCategory
  readonly label: string
  readonly models: readonly CodevalancheDesktopLocalAiCatalogModel[]
}

/*
 * There is deliberately NO `vision` role. Local image input is DESCOPED: the
 * managed engine has no image transport beneath it, so a "Vision Agent" card
 * advertised a capability that is refused at submit — and its role default
 * pushed a 7.66 GB download to get there. Remote vision
 * (openai / gemini / codex) is unaffected and still ships.
 */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_ROLES: readonly CodevalancheDesktopLocalAiRole[] = [
  "coder",
  "architect",
  "quick",
  "product",
]

export const CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS: Record<CodevalancheDesktopLocalAiRole, string> = {
  coder: "Coder Agent",
  architect: "Architect Agent",
  quick: "Quick Assistant",
  product: "UX/Product Agent",
}

type CodevalancheDesktopLocalAiCatalogCandidate = Omit<CodevalancheDesktopLocalAiCatalogModel, "agent" | "agentQualification"> & { readonly agentCandidate: CodevalancheDesktopLocalAiAgentCapabilities }

/**
 * Artifact inventory candidates are not agent permissions. The admission
 * projection below removes `agentCandidate` unless a version-controlled v2
 * record passes the frozen protocol for these exact model bytes.
 */
const CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG_CANDIDATES: readonly CodevalancheDesktopLocalAiCatalogCandidate[] = [
  {
    id: "codevalanche-local-qwen3-8-27b",
    providerId: "creator-local",
    tag: "qwen3.8:27b",
    architecture: "qwen35",
    emitsReasoningChannel: true,
    modelId: "creator-local:qwen3.8:27b",
    label: "Qwen3.8 27B",
    role: "coder",
    roleLabel: CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS.coder,
    category: "recommended",
    hardwareLabel: "64GB RAM recommended",
    contextLabel: "Long-context coding",
    approximateSizeLabel: "About 16.5GB",
    downloadable: true,
    cloudOnly: false,
    // Replaced qwen3-coder:30b as the `coder` default on 2026-08-14 (owner
    // decision recorded in wiki/work/local-models/qwen3.8-27b-update-prep-20260814.md).
    //
    // These candidate tiers are inert unless an admission record passes. They
    // remain here so a future successful rerun restores the measured routing
    // metadata without a second, hand-copied capability table.
    // What is known WITHOUT a drill: this is a DENSE 27B, where the model it
    // replaces was a 30B MoE with ~3B active. Per token the engine reads the
    // whole ~17.1GB rather than a ~1.9GB slice, and on a 16GB card that spills
    // over PCIe — so the speed tier is set at the floor rather than inherited
    // from the MoE's 2. The quality tier is NOT raised on the vendor's own
    // benchmark table; it stays at the incumbent's 3 until our receipts move it.
    agentCandidate: {
      toolLoopReliable: true,
      supportsCodeEdit: true,
      contextWindowTokens: 262_144,
      qualityTier: 3,
      speedTier: 1,
    },
    gguf: {
      repo: "unsloth/Qwen3.8-27B-GGUF",
      file: "Qwen3.8-27B-UD-Q4_K_M.gguf",
      quant: "Q4_K_M",
      sizeBytes: 16_464_440_224,
      // block_count 64 read from the published GGUF metadata on 2026-08-14;
      // +1 output layer. Matches num_hidden_layers in the upstream config.
      gpuLayerCount: 65,
      // `qwen35.*`, read from the installed artifact on 2026-09-05. It states
      // its own key/value length (256), where embedding/heads would answer 213
      // and price the cache 20% low.
      kvHeader: {
        blockCount: 65,
        contextLength: 262_144,
        embeddingLength: 5_120,
        headCount: 24,
        headCountKv: 4,
        keyLength: 256,
        valueLength: 256,
      },
      sha256: "322e194ff79741c7baa497c240f677f54b201b0efab44ca8e50f122b39123482",
      license: {
        id: "apache-2.0",
        sourceRepo: "unsloth/Qwen3.8-27B-GGUF",
        link: "https://huggingface.co/Qwen/Qwen3.8-27B/blob/main/LICENSE",
      },
      sourceRevision: {
        commit: "313447f257f7ebde0b968e4778feef774546ed81",
        ref: "main",
        capturedAt: "2026-08-29T21:14:03.149Z",
      },
      quantProvenance: {
        producer: "unsloth",
        baseModel: "Qwen/Qwen3.8-27B",
        relationship: "third-party",
      },
    },
  },
  {
    // The first-run starter on a computer the 27B does not fit: same model
    // family and engine architecture, a third of the download, 16 GB of RAM.
    id: "codevalanche-local-qwen3-5-9b",
    providerId: "creator-local",
    tag: "qwen3.5:9b",
    architecture: "qwen35",
    emitsReasoningChannel: true,
    modelId: "creator-local:qwen3.5:9b",
    label: "Qwen3.5 9B",
    role: "quick",
    roleLabel: CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS.quick,
    category: "recommended",
    hardwareLabel: "16GB RAM recommended",
    contextLabel: "Long-context text model",
    approximateSizeLabel: "About 5.7GB",
    downloadable: true,
    cloudOnly: false,
    // Not drilled: no reliability is claimed until an admission record says so.
    agentCandidate: {
      toolLoopReliable: false,
      supportsCodeEdit: false,
      contextWindowTokens: 262_144,
      qualityTier: 2,
      speedTier: 4,
    },
    gguf: {
      repo: "unsloth/Qwen3.5-9B-GGUF",
      file: "Qwen3.5-9B-Q4_K_M.gguf",
      quant: "Q4_K_M",
      sizeBytes: 5_680_522_464,
      // `qwen35.*`, read 2026-12-27 from the published header (an HTTP range
      // over the first 16 MB; the weights were not downloaded). 32 blocks,
      // +1 output layer. The embedded template renders `tools`.
      gpuLayerCount: 33,
      kvHeader: {
        blockCount: 32,
        contextLength: 262_144,
        embeddingLength: 4_096,
        headCount: 16,
        headCountKv: 4,
        keyLength: 256,
        valueLength: 256,
      },
      sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
      license: {
        id: "apache-2.0",
        sourceRepo: "unsloth/Qwen3.5-9B-GGUF",
        link: "https://huggingface.co/Qwen/Qwen3.5-9B/blob/main/LICENSE",
      },
      sourceRevision: {
        commit: "3885219b6810b007914f3a7950a8d1b469d598a5",
        ref: "main",
        capturedAt: "2026-12-27T17:45:00.000Z",
      },
      quantProvenance: {
        producer: "unsloth",
        baseModel: "Qwen/Qwen3.5-9B",
        relationship: "third-party",
      },
    },
  },
  {
    id: "codevalanche-local-deepseek-r1-14b",
    providerId: "creator-local",
    tag: "deepseek-r1:14b",
    architecture: "qwen2",
    emitsReasoningChannel: true,
    modelId: "creator-local:deepseek-r1:14b",
    label: "DeepSeek R1 Distill Qwen 14B",
    role: "architect",
    roleLabel: CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS.architect,
    category: "recommended",
    hardwareLabel: "16GB RAM minimum",
    contextLabel: "Reasoning and planning",
    approximateSizeLabel: "About 9.0GB",
    downloadable: true,
    cloudOnly: false,
    agentCandidate: {
      toolLoopReliable: true,
      supportsCodeEdit: true,
      // `qwen2.context_length` from the installed artifact, read 2026-09-05.
      // It said 32,768 here while the header said 131,072: a hand-entered cap
      // that the picker published as this model's maximum and that the sidecar
      // then handed the planner as its CEILING, so no measurement could ever
      // have exceeded it.
      contextWindowTokens: 131_072,
      qualityTier: 3,
      speedTier: 3,
    },
    gguf: {
      repo: "bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF",
      file: "DeepSeek-R1-Distill-Qwen-14B-Q4_K_M.gguf",
      quant: "Q4_K_M",
      sizeBytes: 8_988_110_240,
      // qwen2.block_count 48 read from the installed GGUF header on 2026-09-04,
      // +1 output layer. Without this count the Rust autotune has no layer
      // total to place and persists gpuLayers: 0 -- measured: the model ran on
      // the CPU with an 8K window next to an idle 16 GB GPU.
      gpuLayerCount: 49,
      // `qwen2.*`, read from the installed artifact on 2026-09-05. A dense
      // grouped-query model: one KV head count, no sliding window, no experts,
      // and no stated key length, so the head dimension is 5,120 / 40 = 128.
      kvHeader: {
        blockCount: 48,
        contextLength: 131_072,
        embeddingLength: 5_120,
        headCount: 40,
        headCountKv: 8,
      },
      sha256: "0b319bd0572f2730bfe11cc751defe82045fad5085b4e60591ac2cd2d9633181",
      license: {
        id: "mit",
        sourceRepo: "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B",
        link: "https://huggingface.co/deepseek-ai/DeepSeek-R1-Distill-Qwen-14B/blob/main/LICENSE",
      },
      sourceRevision: {
        commit: "9f5d77d401799416e0702290a691038b44012e0c",
        ref: "main",
        capturedAt: "2026-08-28T15:23:57.863Z",
      },
      quantProvenance: {
        producer: "bartowski",
        baseModel: "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B",
        relationship: "third-party",
      },
      // The template embedded in these bytes never reads `tools` (b10453 warns
      // so at startup), so harness tools never reached the model. llama.cpp's
      // own DeepSeek R1 template at the engine's tag renders them; owner
      // decision D1(a), 2026-10-03. Vendored in desktop/chat-templates/.
      chatTemplateOverride: {
        ggufSha256: "0b319bd0572f2730bfe11cc751defe82045fad5085b4e60591ac2cd2d9633181",
        file: "llama-cpp-deepseek-r1.jinja",
        sha256: "0d11fd8d7cf3f212733d73dfe09ead89a14a18816661dc30ea1fb3147428fba1",
        source: {
          repository: "ggml-org/llama.cpp",
          tag: "b10453",
          commit: "3cb7ffb1a1f612d5e4a46244ae5a3c77ad934a70",
          path: "models/templates/llama-cpp-deepseek-r1.jinja",
          url: "https://raw.githubusercontent.com/ggml-org/llama.cpp/b10453/models/templates/llama-cpp-deepseek-r1.jinja",
        },
        license: {
          id: "MIT",
          file: "LICENSE-llama.cpp.txt",
          sha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
        },
      },
    },
  },
  {
    id: "codevalanche-local-gemma4-26b-a4b",
    providerId: "creator-local",
    tag: "gemma4:26b-a4b",
    architecture: "gemma4",
    emitsReasoningChannel: true,
    modelId: "creator-local:gemma4:26b-a4b",
    label: "Gemma 4 26B-A4B",
    role: "product",
    roleLabel: CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS.product,
    category: "recommended",
    hardwareLabel: "32GB RAM minimum",
    contextLabel: "Long-context text model",
    approximateSizeLabel: "About 14.4GB",
    downloadable: true,
    cloudOnly: false,
    agentCandidate: {
      toolLoopReliable: true,
      supportsCodeEdit: true,
      // `gemma4.context_length` from the installed artifact, read 2026-09-05.
      // Same hand-entered 32,768 cap as DeepSeek above, on the model whose
      // header declares the largest window of the three.
      contextWindowTokens: 262_144,
      qualityTier: 4,
      speedTier: 2,
    },
    gguf: {
      repo: "google/gemma-4-26B-A4B-it-qat-q4_0-gguf",
      file: "gemma-4-26B_q4_0-it.gguf",
      quant: "Q4_0",
      sizeBytes: 14_439_363_584,
      // gemma4.block_count 30 read from the installed GGUF header on 2026-09-04,
      // +1 output layer (128 experts, 8 used per token). Same measurement as
      // DeepSeek above: no count, no GPU placement, 8K on the CPU.
      gpuLayerCount: 31,
      // `gemma4.*`, read from the installed artifact on 2026-09-05, and the
      // hardest of the three: 30 per-layer KV head counts, a 5:1
      // sliding/global pattern, half-size heads on the sliding layers, and 128
      // experts. Its own header prices a token at 20,480 bytes plus a constant
      // 200 MiB for the sliding caches -- 51x below the flat reserve that used
      // to decide its window.
      kvHeader: {
        blockCount: 30,
        contextLength: 262_144,
        embeddingLength: 2_816,
        headCount: 16,
        headCountKvPerLayer: [
          8, 8, 8, 8, 8, 2, 8, 8, 8, 8, 8, 2, 8, 8, 8, 8, 8, 2, 8, 8, 8, 8, 8, 2, 8, 8, 8, 8, 8, 2,
        ],
        keyLength: 512,
        valueLength: 512,
        keyLengthSwa: 256,
        valueLengthSwa: 256,
        slidingWindow: 1_024,
        slidingWindowPattern: [
          true, true, true, true, true, false,
          true, true, true, true, true, false,
          true, true, true, true, true, false,
          true, true, true, true, true, false,
          true, true, true, true, true, false,
        ],
        expertCount: 128,
        expertUsedCount: 8,
      },
      sha256: "3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d",
      // Read from the Hub tree at d1c082be9cf3 on 2026-12-10 (LFS sha256 + size).
      visionAdapter: {
        file: "gemma-4-26B-it-mmproj.gguf",
        sizeBytes: 1_194_828_160,
        sha256: "a359953a076b877db30c31dbbb4c6d93b4a6e017ee5db5784247e4d4c0dd4f3b",
      },
      license: {
        id: "apache-2.0",
        sourceRepo: "google/gemma-4-26B-A4B-it-qat-q4_0-gguf",
        link: "https://ai.google.dev/gemma/docs/gemma_4_license",
      },
      sourceRevision: {
        commit: "d1c082be9cf3c8a514acf63b8761f4b41935842e",
        ref: "main",
        capturedAt: "2026-08-28T15:23:57.863Z",
      },
      quantProvenance: {
        producer: "google",
        baseModel: "google/gemma-4-26B-A4B-it-qat-q4_0-unquantized",
        relationship: "first-party",
      },
    },
  },
  {
    id: "codevalanche-local-lfm2-5-24b-a2b",
    providerId: "creator-local",
    tag: "lfm2.5:24b-a2b",
    architecture: "lfm2moe",
    // Its template opens every answer with `<think>` (the generation prompt is
    // `<|im_start|>assistant\n<think>`), and b10453's LFM2.5 chat handler
    // splits that channel off as reasoning.
    emitsReasoningChannel: true,
    modelId: "creator-local:lfm2.5:24b-a2b",
    label: "LFM2.5 24B-A2B",
    // The fewest active weights per token in the catalog (4 of 64 experts,
    // the "A2B" in its name), which is what the otherwise empty Quick
    // Assistant row is for.
    role: "quick",
    roleLabel: CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS.quick,
    category: "recommended",
    hardwareLabel: "32GB RAM minimum",
    contextLabel: "Long-context text model",
    approximateSizeLabel: "About 14.5GB",
    downloadable: true,
    cloudOnly: false,
    // The GGUF's own template renders `tools` ("List of tools: [...]") and
    // tool calls (`<|tool_call_start|>[name(arg=...)]<|tool_call_end|>`), and
    // llama.cpp b10453 parses exactly that format (`common_chat_params_init_lfm2`,
    // the "LFM2.5" branch), so no template override is bound. Inert, like
    // every candidate, until an admission record passes. Speed is one rung
    // above Gemma's for fewer active parameters per token; quality stays at
    // the incumbents' 3, not raised on the vendor's own benchmarks.
    agentCandidate: {
      toolLoopReliable: true,
      supportsCodeEdit: true,
      // `lfm2moe.context_length` from the published GGUF header, 2026-10-19.
      contextWindowTokens: 131_072,
      qualityTier: 3,
      speedTier: 3,
    },
    gguf: {
      repo: "LiquidAI/LFM2.5-24B-A2B-GGUF",
      // Q4_K_M, not the repo's QAD Q4_0: the card's default command
      // (`llama-cli -hf LiquidAI/LFM2.5-24B-A2B-GGUF`) resolves to Q4_K_M and
      // presents the QAD build as an alternative, without recommending it.
      file: "LFM2.5-24B-A2B-Q4_K_M.gguf",
      quant: "Q4_K_M",
      sizeBytes: 14_526_258_464,
      // lfm2moe.block_count 40 read from the published GGUF header on
      // 2026-10-19, +1 output layer (64 experts, 4 used per token).
      gpuLayerCount: 41,
      // `lfm2moe.*`, read 2026-10-19 from the published header (an HTTP range
      // over the first 16 MiB; the weights were not downloaded). A hybrid:
      // the 30 layers with a zero KV head count are short-convolution layers
      // with no KV cache, so only 10 attention layers price the window —
      // 20,480 bytes per token. No stated key length: 2,048 / 32 = 64.
      kvHeader: {
        blockCount: 40,
        contextLength: 131_072,
        embeddingLength: 2_048,
        headCount: 32,
        headCountKvPerLayer: [
          0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 0,
          0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 0,
        ],
        expertCount: 64,
        expertUsedCount: 4,
      },
      sha256: "d3334405b96228eb9908cdebb5c6194908f2da64282bda852afc3a3910c64e7d",
      license: {
        // The card tags `license: other` with `license_name: lfm1.0` (the LFM
        // Open License); the link is the LICENSE file the card points at.
        id: "other",
        sourceRepo: "LiquidAI/LFM2.5-24B-A2B-GGUF",
        link: "https://huggingface.co/LiquidAI/LFM2.5-24B-A2B-GGUF/blob/main/LICENSE",
      },
      sourceRevision: {
        commit: "0912d33141f77e10705345a6732bfd83f0252fdc",
        ref: "main",
        capturedAt: "2026-10-19T18:48:00.000Z",
      },
      quantProvenance: {
        producer: "LiquidAI",
        baseModel: "LiquidAI/LFM2.5-24B-A2B",
        relationship: "first-party",
      },
    },
  },
]

function projectCodevalancheDesktopLocalAiCatalogCandidate(
  candidate: CodevalancheDesktopLocalAiCatalogCandidate,
): CodevalancheDesktopLocalAiCatalogModel {
  const { agentCandidate, ...artifact } = candidate
  // The declared window travels with the ARTIFACT, not with the permission: it
  // describes the weights, so it survives a missing or failing admission
  // record. Everything the record gates stays below.
  const declared: CodevalancheDesktopLocalAiCatalogModel = {
    ...artifact,
    declaredContextWindowTokens: agentCandidate.contextWindowTokens,
  }
  const record = findCodevalancheDesktopLocalAiAdmissionRecord(candidate.modelId)
  const exactArtifact = Boolean(record && candidate.gguf && record.modelArtifact.sha256 === candidate.gguf.sha256)
  if (!record || !exactArtifact || !isCodevalancheDesktopLocalAiAdmissionRecordAdmitted(record)) return declared
  return {
    ...declared,
    agent: agentCandidate,
    agentQualification: {
      format: "codevalanche-local-agentic-qualification/v2",
      decision: "admitted",
      record,
    },
  }
}

export const CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG: readonly CodevalancheDesktopLocalAiCatalogModel[] =
  CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG_CANDIDATES.map(projectCodevalancheDesktopLocalAiCatalogCandidate)

/** The only local models allowed to enter an agent/write loop. */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_AGENT_CATALOG: readonly CodevalancheDesktopLocalAiCatalogModel[] =
  CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG.filter((model) => Boolean(model.agent))

const defaultAgentModel = CODEVALANCHE_DESKTOP_LOCAL_AI_AGENT_CATALOG[0]
export const CODEVALANCHE_DESKTOP_DEFAULT_LOCAL_AI_ROLE_DEFAULTS: CodevalancheDesktopLocalAiRoleDefaults = defaultAgentModel
  ? Object.fromEntries(CODEVALANCHE_DESKTOP_LOCAL_AI_ROLES.map((role) => [role, defaultAgentModel.modelId]))
  : {}

if (!CODEVALANCHE_DESKTOP_LOCAL_AI_AGENT_CATALOG.every((model) => model.agentQualification
  && isCodevalancheDesktopLocalAiAdmissionRecordAdmitted(model.agentQualification.record))) {
  throw new Error("codevalanche_local_ai_catalog_contains_unadmitted_model")
}

export type CodevalancheDesktopLocalAiCatalogSchemaViolation =
  | "missing_sha256"
  | "invalid_sha256"
  | "missing_license_id"
  | "missing_license_source_repo"
  | "missing_source_revision_commit"
  | "invalid_source_revision_commit"
  | "missing_source_revision_ref"
  | "missing_source_revision_captured_at"
  | "missing_quant_producer"
  | "missing_quant_base_model"
  | "invalid_quant_relationship"
  | CodevalancheDesktopLocalAiChatTemplateOverrideViolation

/**
 * Structural check, not a network/content check: it fails an entry that has
 * no digest or no sourced license recorded, regardless of whether either
 * value is itself correct. That is deliberate — this function's job is to
 * make it impossible for a new downloadable catalog entry to land without
 * both fields, not to re-verify a hash that only a real download can confirm.
 * Reads through untyped indexing so a plain-object fixture with a field
 * deleted (rather than a value satisfying the TS type) is still caught.
 */
export function findCodevalancheDesktopLocalAiCatalogSchemaViolations(
  model: Pick<CodevalancheDesktopLocalAiCatalogModel, "gguf">,
): readonly CodevalancheDesktopLocalAiCatalogSchemaViolation[] {
  if (!model.gguf) return []
  const gguf = model.gguf as Record<string, unknown>
  const violations: CodevalancheDesktopLocalAiCatalogSchemaViolation[] = []
  const sha256 = gguf.sha256
  if (typeof sha256 !== "string" || sha256.length === 0) violations.push("missing_sha256")
  else if (!/^[a-f0-9]{64}$/.test(sha256)) violations.push("invalid_sha256")
  const license = gguf.license as Record<string, unknown> | undefined
  if (!license || typeof license !== "object") {
    violations.push("missing_license_id", "missing_license_source_repo")
  } else {
    if (typeof license.id !== "string" || license.id.trim().length === 0) violations.push("missing_license_id")
    if (typeof license.sourceRepo !== "string" || license.sourceRepo.trim().length === 0) {
      violations.push("missing_license_source_repo")
    }
  }
  // Optional in the TYPE, required HERE — that split is deliberate. Making the
  // fields required in the type would have been enforced by the compiler on the
  // catalog literal and by nothing at all on the shapes that actually reach the
  // store at runtime (mutated entries, fixtures, a record parsed from disk).
  // This gate is the enforcement, and it reads through untyped indexing so a
  // DELETED field is caught rather than compiled away.
  const revision = gguf.sourceRevision as Record<string, unknown> | undefined
  if (!revision || typeof revision !== "object" || Array.isArray(revision)) {
    violations.push(
      "missing_source_revision_commit", "missing_source_revision_ref", "missing_source_revision_captured_at",
    )
  } else {
    const commit = revision.commit
    if (typeof commit !== "string" || commit.trim().length === 0) violations.push("missing_source_revision_commit")
    // A 40-hex Git object name. Anything else is a branch name, a tag, or a
    // truncation — none of which is immutable, which is the whole point.
    else if (!/^[a-f0-9]{40}$/.test(commit)) violations.push("invalid_source_revision_commit")
    if (typeof revision.ref !== "string" || revision.ref.trim().length === 0) {
      violations.push("missing_source_revision_ref")
    }
    const capturedAt = revision.capturedAt
    if (typeof capturedAt !== "string" || !Number.isFinite(Date.parse(capturedAt))) {
      violations.push("missing_source_revision_captured_at")
    }
  }
  const quant = gguf.quantProvenance as Record<string, unknown> | undefined
  if (!quant || typeof quant !== "object" || Array.isArray(quant)) {
    violations.push("missing_quant_producer", "missing_quant_base_model", "invalid_quant_relationship")
  } else {
    if (typeof quant.producer !== "string" || quant.producer.trim().length === 0) {
      violations.push("missing_quant_producer")
    }
    if (typeof quant.baseModel !== "string" || quant.baseModel.trim().length === 0) {
      violations.push("missing_quant_base_model")
    }
    if (quant.relationship !== "first-party" && quant.relationship !== "third-party") {
      violations.push("invalid_quant_relationship")
    }
  }
  // A template override is optional, but a corrupt pin or a binding to other
  // bytes is a violation like any other (R16 / H-L10B-08).
  violations.push(...findCodevalancheDesktopLocalAiChatTemplateOverrideViolations(gguf))
  return violations
}

/**
 * Fail-closed gate for the whole catalog: throws on the first entry missing
 * a digest or license instead of returning a report a caller could ignore.
 */
export function assertCodevalancheDesktopLocalAiCatalogSchema(
  catalog: readonly Pick<CodevalancheDesktopLocalAiCatalogModel, "id" | "gguf">[] = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG,
): void {
  for (const model of catalog) {
    const violations = findCodevalancheDesktopLocalAiCatalogSchemaViolations(model)
    if (violations.length > 0) {
      throw new Error(
        `Codevalanche local AI catalog entry "${model.id}" is missing required download metadata: ${violations.join(", ")}`,
      )
    }
  }
}

export type CodevalancheDesktopLocalAiCatalogArtifactPairViolation =
  | "missing_upstream_pointer"
  | "unparsable_upstream_pointer"
  | "sha256_not_from_upstream_pointer"
  | "size_not_from_upstream_pointer"

/**
 * Provenance check, and the reason it exists: `sha256` and `sizeBytes` only
 * describe the SAME artifact revision if they were read out of the SAME
 * upstream Git-LFS pointer record. Nothing about a digest and a byte count is
 * checkable against each other in isolation — so this compares the recorded
 * pair against the captured register, where oid and size are two fields of one
 * record, and rejects any entry that mixes revisions.
 *
 * A mixed pair is not cosmetic. The Rust downloader guards on
 * `gguf.sizeBytes` (Content-Length match, the per-chunk ceiling, and the
 * completed-size assert) BEFORE it ever compares the hash, so an entry whose
 * size names an older revision than its digest can never finish a download —
 * it aborts on size every time.
 *
 * Fail-closed: an entry with no register record is a violation, not a skip.
 */
export function findCodevalancheDesktopLocalAiCatalogArtifactPairViolations(
  model: Pick<CodevalancheDesktopLocalAiCatalogModel, "gguf">,
  register: readonly CodevalancheDesktopLocalAiUpstreamPointerRecord[] = CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS,
): readonly CodevalancheDesktopLocalAiCatalogArtifactPairViolation[] {
  if (!model.gguf) return []
  const gguf = model.gguf as Record<string, unknown>
  const record = findCodevalancheDesktopLocalAiUpstreamPointer(String(gguf.repo), String(gguf.file), register)
  if (!record) return ["missing_upstream_pointer"]
  const upstream = parseCodevalancheHuggingFaceLfsPointer(record.pointerText)
  if (!upstream) return ["unparsable_upstream_pointer"]
  const violations: CodevalancheDesktopLocalAiCatalogArtifactPairViolation[] = []
  if (gguf.sha256 !== upstream.sha256) violations.push("sha256_not_from_upstream_pointer")
  if (gguf.sizeBytes !== upstream.sizeBytes) violations.push("size_not_from_upstream_pointer")
  return violations
}

/**
 * Fail-closed gate over the whole catalog: throws on the first entry whose
 * digest and size cannot both belong to one artifact.
 */
export function assertCodevalancheDesktopLocalAiCatalogArtifactPairs(
  catalog: readonly Pick<CodevalancheDesktopLocalAiCatalogModel, "id" | "gguf">[] = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG,
  register: readonly CodevalancheDesktopLocalAiUpstreamPointerRecord[] = CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS,
): void {
  for (const model of catalog) {
    const violations = findCodevalancheDesktopLocalAiCatalogArtifactPairViolations(model, register)
    if (violations.length > 0) {
      throw new Error(
        `Codevalanche local AI catalog entry "${model.id}" records a digest and a size that cannot both belong to one artifact: ${violations.join(", ")}`,
      )
    }
  }
}

export {
  findCodevalancheDesktopLocalAiCatalogSelfDescriptionViolations,
  measureCodevalancheDesktopLocalAiSizeLabelGap,
  parseCodevalancheDesktopLocalAiApproximateSizeLabel,
  parseCodevalancheDesktopLocalAiMemoryGuidance,
  type CodevalancheDesktopLocalAiCatalogSelfDescriptionViolation,
  type CodevalancheDesktopLocalAiMemoryGuidance,
} from "./local-models/codevalancheDesktopLocalAiCatalogSelfDescription.ts"

/**
 * Fail-closed gate over the whole catalog: throws on the first entry that does
 * not describe the artifact its own `repo`/`file` name.
 */
export function assertCodevalancheDesktopLocalAiCatalogSelfDescription(
  catalog: readonly Pick<
    CodevalancheDesktopLocalAiCatalogModel, "id" | "gguf" | "approximateSizeLabel"
  >[] = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG,
): void {
  for (const model of catalog) {
    const violations = findCodevalancheDesktopLocalAiCatalogSelfDescriptionViolations(model)
    if (violations.length > 0) {
      throw new Error(
        `Codevalanche local AI catalog entry "${model.id}" does not describe the artifact it points at: ${violations.join(", ")}`,
      )
    }
  }
}

export function findCodevalancheDesktopLocalAiCatalogModel(modelIdOrTag: string): CodevalancheDesktopLocalAiCatalogModel | null {
  const trimmed = modelIdOrTag.trim()
  if (!trimmed) return null
  const direct = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG.find((model) => model.modelId === trimmed || model.tag === trimmed)
  if (direct) return direct
  // Migrated onto the shared classifier. Only the managed creator-local catalog
  // is addressable by a qualified id here; that restriction is this catalog's
  // own, and stays out of the classifier.
  const selection = classifyCodevalancheModelSelection(trimmed)
  if (selection.kind !== "qualified" || selection.driverId !== "creator-local") return null
  return CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG.find((model) => model.modelId === selection.qualifiedId) ?? null
}

/**
 * The declared context window for a catalogued model, by qualified id or by the
 * bare engine tag the load plan speaks.
 *
 * The one door for "what does the catalog say this model can hold", so the
 * context-window projection reads a fact rather than reaching into the gated
 * `agent` block and finding it absent. Null for anything this catalog does not
 * carry — an imported registry model's window is a property of the file on
 * disk, and the registry answers for it.
 */
export function findCodevalancheDesktopLocalAiDeclaredContextWindowTokens(
  modelIdOrTag: string,
): number | null {
  const declared = findCodevalancheDesktopLocalAiCatalogModel(modelIdOrTag)?.declaredContextWindowTokens
  return Number.isSafeInteger(declared) && (declared as number) > 0 ? declared as number : null
}

/**
 * Whether a local model may run the agent loop.
 *
 * Parity-or-Copy (owner decision 2026-08-14): a local model carries the same
 * limits as a cloud harness, gated only by the selected mode. A cloud harness
 * does not keep a list of models allowed to use tools, so neither does this:
 * every concrete model on a local provider is admitted, and a model that
 * drives the tool loop badly shows that in its answers rather than being
 * refused. The catalog's `agent` flags and the legacy persisted activation
 * list are presentation/backward-compatibility data only.
 */
export function isCodevalancheDesktopLocalAiCodingModelEnabled(
  modelId: string,
  _explicitlyEnabledModelIds: readonly string[] = [],
): boolean {
  return Boolean(normalizeLocalCodingModelId(modelId))
}

const CODEVALANCHE_DESKTOP_LOCAL_CODING_DRIVER_IDS: readonly string[] = [
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
]

/**
 * Migrated onto the shared classifier, and kept byte-identical in outcome to
 * normalizeCodevalancheDesktopLocalAiCodingModelIds in codevalancheDesktopSettings.ts:
 * the two must agree, or a model saved as enabled would not be found enabled.
 * The local-driver allowlist and the `local-auto` placeholder refusal are this
 * surface's own rules and stay here.
 */
function normalizeLocalCodingModelId(modelId: string): string {
  const selection = classifyCodevalancheModelSelection(modelId)
  if (selection.kind !== "qualified") return ""
  if (!CODEVALANCHE_DESKTOP_LOCAL_CODING_DRIVER_IDS.includes(selection.driverId)) return ""
  return selection.modelId.toLowerCase() === "local-auto" ? "" : selection.qualifiedId
}
