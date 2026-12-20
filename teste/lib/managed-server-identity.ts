import { CodevalancheWorkspacePreviewSessionSchema } from "../../lib/codevalanche/workspace/schemas/preview.ts"

/** Only canonical managed-session fields identify the server; HTTP content cannot prove continuity. */
export function managedServerIdentity(value: unknown, workspaceId: string) {
  const parsed = CodevalancheWorkspacePreviewSessionSchema.safeParse(value)
  if (!parsed.success || parsed.data.status !== "running" || parsed.data.workspaceId !== workspaceId
    || parsed.data.pid === null || parsed.data.startedAt === null || parsed.data.url === null || parsed.data.port === null) {
    throw Error("Serverul gestionat trebuie să fie activ și identificat în proiectul probei.")
  }
  const { pid, startedAt, launchId, url, port } = parsed.data
  const address = new URL(url)
  if (address.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname)
    || port === 3000 || Number(address.port) !== port) throw Error("Preview-ul gestionat trebuie să publice propriul port HTTP local, diferit de 3000.")
  return Object.freeze({ workspaceId, pid, startedAt, launchId: launchId ?? null, url, port })
}

type ManagedServerIdentity = ReturnType<typeof managedServerIdentity>

export function assertSameManagedServer(before: ManagedServerIdentity, after: ManagedServerIdentity) {
  if (before.workspaceId !== after.workspaceId || before.pid !== after.pid
    || before.startedAt !== after.startedAt || before.launchId !== after.launchId
    || before.url !== after.url || before.port !== after.port) {
    throw Error("Serverul gestionat a fost înlocuit sau repornit între cele două ture.")
  }
}
