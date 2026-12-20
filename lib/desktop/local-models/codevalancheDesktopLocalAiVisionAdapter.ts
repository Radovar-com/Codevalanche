/**
 * The vision adapter (`mmproj-*.gguf`) downloaded with a model so it can read
 * images: the F16 projector when published (llama.cpp's own default), else the
 * first one with a digest. None without a digest: every download is verified.
 */
export function pickCodevalancheDiscoverVisionAdapter(
  files: readonly { readonly file: string; readonly sizeBytes: number; readonly sha256?: string | null }[],
): { file: string; sizeBytes: number; sha256: string } | null {
  const verified = files.filter((entry) => typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/iu.test(entry.sha256))
  const picked = verified.find((entry) => /(?:^|[-_.])f16[-_.]/iu.test(entry.file)) ?? verified[0]
  return picked ? { file: picked.file, sizeBytes: picked.sizeBytes, sha256: (picked.sha256 as string).toLowerCase() } : null
}
