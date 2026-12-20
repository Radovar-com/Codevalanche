/**
 * The name a person reads for a local model (owner, 20 Oct 2026).
 *
 * Hugging Face repos publish quantized weights as `<model>-GGUF`; the suffix is
 * a file-format marker, not part of the model's name, and every model in Local
 * Models is a GGUF, so it only made each name longer. Display only: the repo
 * id, the download request and every stored identity keep the real string.
 * Safe in the settings client.
 */
export function formatCodevalancheLocalModelDisplayName(name: string): string {
  const stripped = name.replace(/[-_.\s]gguf(?=$|[-_.\s])/giu, "").replace(/\s{2,}/gu, " ").trim()
  return stripped || name
}
