export type WebRemotePublicConfig = Readonly<{
  accountOrigin: string
  publishableKey: string
  relayOrigin: string
  viewerOrigin: string
  setupRequired: boolean
}>
export function readWebRemotePublicConfig(value?: unknown): WebRemotePublicConfig
export const readWebRemoteConfig: typeof readWebRemotePublicConfig
export function webRemoteHeaders(config?: unknown, options?: { styleNonce?: string }): Record<string, string>
