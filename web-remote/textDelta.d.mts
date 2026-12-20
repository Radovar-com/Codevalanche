export interface WebRemoteTextDeltaReader {
  readonly enabled: boolean
  path(base?: string): string
  read(body: unknown): { catalog: unknown; resnapshot?: undefined } | { resnapshot: true; catalog?: undefined }
}
export function createWebRemoteTextDeltaReader(): WebRemoteTextDeltaReader
export function readWebRemoteCatalog<T extends { status: number; body: unknown }>(reader: WebRemoteTextDeltaReader, request: (path: string) => Promise<T>): Promise<T>
