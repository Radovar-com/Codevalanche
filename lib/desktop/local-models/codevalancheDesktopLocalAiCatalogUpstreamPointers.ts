// GENERATED FILE - do not hand-edit.
// Regenerate with:
//   node --experimental-strip-types --experimental-specifier-resolution=node \
//     scripts/capture-codevalanche-local-ai-catalog-upstream-pointers.mjs
//
// Each pointerText is the verbatim body of
// https://huggingface.co/<repo>/raw/main/<file> as Hugging Face served it at
// the capture time below. A Git-LFS pointer names ONE artifact revision: its
// oid and its size are two fields of a single record, so a catalog entry whose
// sha256 and sizeBytes both come from one record here is internally
// consistent by construction, and one that mixes revisions cannot be.
//
// Captured at: 2026-10-19T18:59:34.624Z

export type CodevalancheDesktopLocalAiUpstreamPointerRecord = {
  readonly catalogId: string
  readonly repo: string
  readonly file: string
  /** Verbatim Git-LFS pointer body, exactly as served. */
  readonly pointerText: string
}

export const CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS_CAPTURED_AT = "2026-10-19T18:59:34.624Z"

export const CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS:
  readonly CodevalancheDesktopLocalAiUpstreamPointerRecord[] = [
  {
    catalogId: "codevalanche-local-qwen3-8-27b",
    repo: "unsloth/Qwen3.8-27B-GGUF",
    file: "Qwen3.8-27B-UD-Q4_K_M.gguf",
    pointerText: "version https://git-lfs.github.com/spec/v1\noid sha256:322e194ff79741c7baa497c240f677f54b201b0efab44ca8e50f122b39123482\nsize 16464440224\n",
  },
  {
    // Captured 2026-12-27, when this model joined the catalog.
    catalogId: "codevalanche-local-qwen3-5-9b",
    repo: "unsloth/Qwen3.5-9B-GGUF",
    file: "Qwen3.5-9B-Q4_K_M.gguf",
    pointerText: "version https://git-lfs.github.com/spec/v1\noid sha256:03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8\nsize 5680522464\n",
  },
  {
    catalogId: "codevalanche-local-deepseek-r1-14b",
    repo: "bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF",
    file: "DeepSeek-R1-Distill-Qwen-14B-Q4_K_M.gguf",
    pointerText: "version https://git-lfs.github.com/spec/v1\noid sha256:0b319bd0572f2730bfe11cc751defe82045fad5085b4e60591ac2cd2d9633181\nsize 8988110240\n",
  },
  {
    catalogId: "codevalanche-local-gemma4-26b-a4b",
    repo: "google/gemma-4-26B-A4B-it-qat-q4_0-gguf",
    file: "gemma-4-26B_q4_0-it.gguf",
    pointerText: "version https://git-lfs.github.com/spec/v1\noid sha256:3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d\nsize 14439363584\n",
  },
  {
    catalogId: "codevalanche-local-lfm2-5-24b-a2b",
    repo: "LiquidAI/LFM2.5-24B-A2B-GGUF",
    file: "LFM2.5-24B-A2B-Q4_K_M.gguf",
    pointerText: "version https://git-lfs.github.com/spec/v1\noid sha256:d3334405b96228eb9908cdebb5c6194908f2da64282bda852afc3a3910c64e7d\nsize 14526258464\n",
  },
]

export type CodevalancheDesktopLocalAiUpstreamArtifact = {
  readonly sha256: string
  readonly sizeBytes: number
}

/**
 * Strict Git-LFS pointer parser. Returns null rather than a partial artifact:
 * a pointer that does not yield BOTH fields cannot vouch for a pair, and a
 * caller must treat that as a violation, not as an absent check.
 *
 * CRLF-tolerant on purpose: this ships on Windows, and a pointer body that
 * arrives with CRLF line endings must still parse rather than degrade into an
 * "unparsable" verdict that would look like an upstream problem.
 */
export function parseCodevalancheHuggingFaceLfsPointer(pointerText: string): CodevalancheDesktopLocalAiUpstreamArtifact | null {
  if (typeof pointerText !== "string") return null
  const oid = pointerText.match(/^oid sha256:([a-f0-9]{64})\r?$/m)
  const size = pointerText.match(/^size (\d+)\r?$/m)
  if (!oid || !size) return null
  const sizeBytes = Number(size[1])
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return null
  return { sha256: oid[1]!, sizeBytes }
}

export function findCodevalancheDesktopLocalAiUpstreamPointer(
  repo: string,
  file: string,
  register: readonly CodevalancheDesktopLocalAiUpstreamPointerRecord[] = CODEVALANCHE_DESKTOP_LOCAL_AI_UPSTREAM_POINTERS,
): CodevalancheDesktopLocalAiUpstreamPointerRecord | null {
  return register.find((record) => record.repo === repo && record.file === file) ?? null
}
