import type {
  CodevalancheDesktopComputerUseHostEvent,
  CodevalancheDesktopComputerUseHostPort,
} from "./codevalancheDesktopComputerUseAuthority.ts"

/**
 * The host process is started by the first request that needs it (CU-14), not
 * when the runtime is built. The runtime is built for every agent run the
 * sidecar serves, so the host used to start seconds after app launch and run
 * all day with Computer Use switched off. The runtime only sends a request when
 * the switch is on (a status read with the switch off answers without the
 * host), so "lazily" means "only while the feature is on".
 */
export function createLazyCodevalancheDesktopComputerUseHostPort(
  createClient: () => Pick<CodevalancheDesktopComputerUseHostPort, "request" | "stop">
    & Partial<Pick<CodevalancheDesktopComputerUseHostPort, "onEvent" | "isRunning">>,
): CodevalancheDesktopComputerUseHostPort {
  type Client = ReturnType<typeof createClient>
  let client: Client | null = null
  const listeners = new Set<(event: CodevalancheDesktopComputerUseHostEvent) => void>()
  const acquire = (): Client => {
    if (client) return client
    const created = createClient()
    client = created
    created.onEvent?.((event) => {
      for (const listener of [...listeners]) listener(event)
    })
    return created
  }
  return {
    request: (envelope, signal) => signal?.aborted
      ? Promise.reject(new Error("computer_use_host_request_cancelled"))
      : acquire().request(envelope, signal),
    stop: async () => {
      await client?.stop()
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    isRunning: () => client?.isRunning?.() ?? false,
  }
}
