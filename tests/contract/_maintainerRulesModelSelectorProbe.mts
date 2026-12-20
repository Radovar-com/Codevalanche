// The composer model selector as it stands (Maintainer: "do not change the composer model selector or the
// Favorite models row"): what the menu is built of, and the rows a fixed catalog gives.
import { readFileSync } from "node:fs"
import {
  buildCodevalancheStudioModelPickerGroups,
  listCodevalancheStudioModelPickerGroupSources,
} from "../../app/studio/_components/codevalancheStudioModelPickerGroups.ts"
import type { CodevalancheChatModelOption } from "../../app/studio/_components/codevalancheStudioModelPickerCatalog.ts"

export const MODEL_SELECTOR_FILES = [
  "app/studio/_components/CodevalancheStudioModelPicker.tsx",
  "app/studio/_components/CodevalancheStudioComposerModelControls.tsx",
] as const

/** The selector's structure: its test ids, roles, aria attributes and the components it is made of, in order of first use. */
export function readModelSelectorStructure(root: URL): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const file of MODEL_SELECTOR_FILES) {
    const source = readFileSync(new URL(file, root), "utf8")
    const marks = [...source.matchAll(/data-testid=(\{`[^`]*`\}|"[^"]*")|\brole="([^"]+)"|\b(aria-[a-z]+)=|<([A-Z][A-Za-z0-9]*)[\s/]/g)]
      .map(m => m[1] ?? (m[2] ? `role=${m[2]}` : m[3] ?? `<${m[4]}>`))
    out[file] = [...new Set(marks)]
  }
  return out
}

type Option = CodevalancheChatModelOption
const LOGIN = { connectionId: "conn_claude", profileId: "default", alias: "owner", isActive: true }
const runsIn = (harnessId: string) => [{ harnessId, executable: true, reason: null }] as unknown as NonNullable<Option["harnessAvailability"]>
const choice = (connectionId: string, driverId: string, modelId: string, harnessId: string) =>
  ({ connectionId, driverId, modelId, harnessId }) as unknown as NonNullable<Option["modelChoice"]>
const CATALOG: Option[] = [
  { id: "anthropic-cli:opus", label: "Opus 5.5", provider: "anthropic-cli", providerStatus: "ready", modelChoice: choice("conn_claude", "anthropic-cli", "opus", "claude-code"), harnessAvailability: runsIn("claude-code"), connections: [LOGIN] },
  { id: "anthropic:claude-opus-5-5", label: "Opus 5.5", provider: "anthropic", providerStatus: "ready", modelChoice: choice("conn_key", "anthropic", "claude-opus-5-5", "claude-code"), harnessAvailability: runsIn("claude-code") },
  { id: "codex:gpt-6", label: "GPT-6", provider: "codex", providerStatus: "ready", modelChoice: choice("conn_codex", "codex", "gpt-6", "codex"), harnessAvailability: runsIn("codex") },
  { id: "creator-local:qwen", label: "Qwen 3", provider: "creator-local", providerStatus: "ready" },
] as unknown as Option[]

/** The rows a fixed catalog gives: one per model, what a click binds, and its connections. */
export function readModelSelectorRows(selectedModelId = "codex:gpt-6") {
  return buildCodevalancheStudioModelPickerGroups(CATALOG, selectedModelId, "anthropic-cli:opus").map(group => ({
    id: group.id,
    label: group.label,
    binds: group.preferred.id,
    variants: group.variants.map(variant => variant.id),
    sources: listCodevalancheStudioModelPickerGroupSources(group, selectedModelId).map(source => source.id),
  }))
}
