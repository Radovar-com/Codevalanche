/** Secret-free native history delivery evidence, never an inference from personal text. */
export type CodexApplicationContextCheckpoint = {
  readonly valueSha256: string
  readonly bindingSha256: string
  readonly source: "additional_context" | "legacy_composed"
}

export function normalizeCodexApplicationContextCheckpoint(value: unknown): CodexApplicationContextCheckpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Partial<CodexApplicationContextCheckpoint>
  return typeof raw.valueSha256 === "string" && /^[a-f0-9]{64}$/u.test(raw.valueSha256)
    && typeof raw.bindingSha256 === "string" && /^[a-f0-9]{64}$/u.test(raw.bindingSha256)
    && (raw.source === "additional_context" || raw.source === "legacy_composed")
    ? { valueSha256: raw.valueSha256, bindingSha256: raw.bindingSha256, source: raw.source } : null
}
