export type CodevalancheProviderUsagePayload<TUsage> = {
  providers?: Record<string, TUsage | undefined>
  connections?: Record<string, Record<string, TUsage | undefined> | undefined>
}

/**
 * Reads the two namespaces published by the usage route without inventing a
 * fallback between them. The provider row describes the active machine
 * credential; peer rows are addressable only by their exact connection id.
 */
export function projectCodevalancheProviderConnectionUsage<TUsage>(
  payload: CodevalancheProviderUsagePayload<TUsage>,
  providerId: string,
): { provider: TUsage | null; connections: Record<string, TUsage> } {
  const familyConnections = payload.connections?.[providerId]
  const connections = familyConnections && typeof familyConnections === "object"
    ? Object.fromEntries(
      Object.entries(familyConnections).filter(([connectionId, usage]) => connectionId.trim() && usage !== undefined),
    ) as Record<string, TUsage>
    : {}

  return {
    provider: payload.providers?.[providerId] ?? null,
    connections,
  }
}
