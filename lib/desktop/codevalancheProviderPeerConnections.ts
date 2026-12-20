export const CODEVALANCHE_PROVIDER_CONNECTION_LIMIT = 10

type CodevalancheProviderPeerConnectionMethod = "subscription" | "api_key"
type CodevalancheProviderPeerConnectionState = "connected" | "not_connected" | "pending"

type CodevalancheProviderPeerConnectionCapabilities = {
  readonly canRefresh: boolean
  readonly canReconnect: boolean
  readonly canDisconnect: boolean
  readonly canRemove: boolean
  readonly canRename: boolean
  readonly canValidate: boolean
}

type CodevalancheProviderPeerUsageWindow = {
  readonly label: string
  readonly percentUsed: number | null
  readonly resetAtMs: number | null
}

type CodevalancheProviderPeerRuntime = {
  readonly source: string
  readonly version: string | null
}

export type CodevalancheProviderPeerConnectionInput = {
  readonly providerFamilyId: string
  readonly driverId: string
  readonly profileId: string
  readonly connectionId: string | null
  readonly alias: string
  readonly method: CodevalancheProviderPeerConnectionMethod
  readonly state: CodevalancheProviderPeerConnectionState
  readonly identity: string | null
  readonly organization: string | null
  readonly project: string | null
  readonly planTier: string | null
  readonly usageWindows: readonly CodevalancheProviderPeerUsageWindow[]
  readonly runtime: CodevalancheProviderPeerRuntime | null
  readonly capabilities: CodevalancheProviderPeerConnectionCapabilities
}

export type CodevalancheProviderPeerConnection = CodevalancheProviderPeerConnectionInput & {
  readonly selectable: boolean
  readonly preservedExcess: boolean
}

export type CodevalancheProviderPeerConnectionList = {
  readonly connections: readonly CodevalancheProviderPeerConnection[]
  readonly connectionCount: number
  readonly excessCount: number
  readonly atLimit: boolean
  readonly canAdd: boolean
}

export function resolveCodevalancheProviderConnectionCapacity(input: {
  readonly managedProfiles: number
  readonly reservedConnections: number
}) {
  const managedProfiles = normalizeConnectionCount(input.managedProfiles)
  const reservedConnections = normalizeConnectionCount(input.reservedConnections)
  const connectionCount = managedProfiles + reservedConnections
  return {
    connectionCount,
    limit: CODEVALANCHE_PROVIDER_CONNECTION_LIMIT,
    atLimit: connectionCount >= CODEVALANCHE_PROVIDER_CONNECTION_LIMIT,
    canAdd: connectionCount < CODEVALANCHE_PROVIDER_CONNECTION_LIMIT,
  }
}

export function buildCodevalancheProviderPeerConnectionList(
  input: readonly CodevalancheProviderPeerConnectionInput[],
): CodevalancheProviderPeerConnectionList {
  const familyIds = new Set(input.map((row) => row.providerFamilyId))
  if (familyIds.size > 1) throw new Error("mixed_provider_connection_families")

  const connectionIds = new Set<string>()
  for (const row of input) {
    if (!row.connectionId) continue
    if (connectionIds.has(row.connectionId)) throw new Error("duplicate_provider_connection_id")
    connectionIds.add(row.connectionId)
  }

  const connections = input.map((row, index): CodevalancheProviderPeerConnection => {
    const preservedExcess = index >= CODEVALANCHE_PROVIDER_CONNECTION_LIMIT
    return {
      ...row,
      usageWindows: row.usageWindows.map((window) => ({ ...window })),
      runtime: row.runtime ? { ...row.runtime } : null,
      capabilities: { ...row.capabilities },
      selectable: !preservedExcess && row.state === "connected" && row.connectionId !== null,
      preservedExcess,
    }
  })
  const connectionCount = connections.length
  return {
    connections,
    connectionCount,
    excessCount: Math.max(0, connectionCount - CODEVALANCHE_PROVIDER_CONNECTION_LIMIT),
    atLimit: connectionCount >= CODEVALANCHE_PROVIDER_CONNECTION_LIMIT,
    canAdd: connectionCount < CODEVALANCHE_PROVIDER_CONNECTION_LIMIT,
  }
}

function normalizeConnectionCount(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}
