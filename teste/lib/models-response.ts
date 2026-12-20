import { readCodevalancheConfiguredConnectionInventory, type CodevalancheConfiguredConnection } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { classifyCodevalancheModelSelection } from "../../lib/ai/codevalancheProviderContracts.ts"
import { CodevalancheModelChoiceSchema } from "../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"

/** /models uses HTTP status and its inventory schema, not the workspace {ok:true} envelope. */
export function readPlaylistModelsResponse(response: { ok: boolean; status: number; data: unknown }) {
  if (!response.ok || response.status < 200 || response.status >= 300
    || !response.data || typeof response.data !== "object" || Array.isArray(response.data)) {
    throw Error("Lista reală de modele nu a fost primită de la aplicație.")
  }
  const inventory = readCodevalancheConfiguredConnectionInventory(
    (response.data as Record<string, unknown>).configuredConnectionInventory,
  )
  if (!inventory) throw Error("Inventarul real al conexiunilor nu respectă contractul aplicației.")
  return inventory
}

type NativeDescriptor = Pick<CodevalancheConfiguredConnection, "kind" | "method" | "harnessId" | "driverId" | "modelReferences"> & { connectionId: string }

/** References belong to their parsed inventory entry; optional exact choice is not required by /models. */
export function pickPlaylistNativeModel(connection: NativeDescriptor, harness: "codex" | "claude-code") {
  const driver = harness === "codex" ? "codex" : "anthropic-cli"
  if (connection.kind !== "native_account" || connection.method !== "official_login"
    || connection.harnessId !== harness || connection.driverId !== driver) throw Error("Conexiunea nu aparține CLI-ului oficial cerut.")
  const references = connection.modelReferences.filter(reference => {
    const selected = classifyCodevalancheModelSelection(reference.modelId)
    if (selected.kind !== "qualified" || selected.driverId !== driver) return false
    const exact = reference.choice
    return !exact || exact.connectionId === connection.connectionId && exact.driverId === driver && exact.harnessId === harness
  })
  const preferred = references.find(reference => {
    const selected = classifyCodevalancheModelSelection(reference.modelId)
    return selected.kind === "qualified" && (harness === "codex" ? selected.modelId === "gpt-6-sol" : selected.modelId === "claude-haiku-5-5")
  })
  if (harness === "claude-code" && !preferred) throw Error("Haiku 5.5 nu este disponibil în conexiunea de test; nu folosim un model înlocuitor.")
  const model = preferred ?? references[0]
  if (!model) throw Error("Conexiunea CLI reală nu oferă un model calificat pentru driverul său.")
  return model
}

/** A descriptor is not dispatch authority: seed definitions from the row the UI offers. */
export function pickPlaylistOfferedModel(data: unknown, modelId: string, harness: "codex" | "claude-code") {
  const expected = classifyCodevalancheModelSelection(modelId)
  const driver = harness === "codex" ? "codex" : "anthropic-cli"
  if (expected.kind !== "qualified" || expected.driverId !== driver) throw Error("Modelul nu aparține CLI-ului cerut.")
  const models = data && typeof data === "object" && "models" in data && Array.isArray(data.models) ? data.models : []
  const matches = models.flatMap(row => {
    if (!row || typeof row !== "object" || row.id !== modelId || row.storedOnly === true) return []
    const parsed = CodevalancheModelChoiceSchema.safeParse(row.modelChoice)
    if (!parsed.success) return []
    const choice = parsed.data
    if (choice.driverId !== driver || choice.harnessId !== harness || choice.modelId !== expected.modelId) return []
    if (choice.connectionId.startsWith("cvconn_") && !(typeof choice.options?.nativeSourceRef === "string" && choice.options.nativeSourceRef.length > 0)) return []
    return [{ modelId, choice }]
  })
  if (matches.length !== 1) throw Error("Modelul real nu oferă o singură legătură nativă calificată.")
  return matches[0]!
}
