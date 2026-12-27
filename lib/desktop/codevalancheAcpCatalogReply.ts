import { z } from "zod"
import { OK, UNAVAILABLE, Snapshot, Registry, Runtime, Failure } from "../generated/contracts/workspace-routes/acp-catalog.ts"
import { parseCodevalancheAcpRegistry, type CodevalancheAcpRegistryEntry } from "./codevalancheAcpRegistry.ts"

// Older catalog replies did not include cache provenance. The original
// registry parser owns the rows, including duplicate IDs and distribution rules.
const metadata = Registry.pick({ state: true, fetchedAt: true })
export type AcpAgentDirectory = z.output<typeof metadata> & {
  agents: CodevalancheAcpRegistryEntry[]
  runtime: z.output<typeof Runtime>
}

const absent = z.never().optional()
const snapshot = Snapshot.extend({
  registry: Registry.partial({ source: true, revision: true, ageMs: true }),
  error: absent, code: absent, errorCode: absent, issues: absent,
})

export async function readAcpCatalogReply(response: Response) {
  const raw: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const failure = response.status === UNAVAILABLE ? Failure.safeParse(raw).data : undefined
    return failure?.ok === false ? { kind: "unavailable" as const, error: failure.error }
      : { kind: "refused" as const }
  }
  const receipt = response.status === OK ? snapshot.safeParse(raw).data : undefined
  if (!receipt?.ok) return { kind: "invalid" as const }
  const { state, fetchedAt, entries } = receipt.registry
  const agents = parseCodevalancheAcpRegistry({ version: "1.0.0", agents: entries }).agents
  return { kind: "catalog" as const, catalog: { state, fetchedAt, agents, runtime: receipt.runtime } satisfies AcpAgentDirectory }
}
