/** Credentials are consumed only by transport/vault; never publish in state or URLs. */
export interface BrowserRemotePairing {
  version: 1;
  bridgeId: string;
  baseUrl: string;
  tlsSpkiSha256: string;
  deviceId: string;
  deviceSecret: string;
  relay: { v: 1; url: string; roomId: string; epoch: number };
}
export interface BrowserRemoteAuthStampIdentity { roomId: string; deviceId: string; epoch: number }

/** Closed native GET authority from the committed companion browser catalog. */
export const BROWSER_REMOTE_READ_OPERATION_IDS = [
  "studio.bootstrap", "projects.list", "workspace.read", "conversations.list", "conversations.report",
  "conversations.harnessTurn", "conversations.activityContext", "files.tree", "files.read", "panels.read",
  "uiState.read", "models.read", "settings.read", "companion.options", "sourceControl.read", "queue.read",
  "goals.read", "runs.list", "runs.events", "runs.events.detail", "runs.steps", "session.read",
  "providers.inventory", "runs.running", "runs.read", "runs.recoveryState", "conversations.slice",
  "files.status", "permissions.read", "attachments.asset.read", "attachments.produced.read",
] as const;
type BrowserRemoteReadOperationId = typeof BROWSER_REMOTE_READ_OPERATION_IDS[number];

export interface BrowserRemoteRequest {
  method: "GET" | "POST";
  /** Exact companion path and query spelling; never an absolute URL. */
  path: string;
  body?: unknown;
  /** Local intent ID. Existing relay channel owns its distinct wire request ID. */
  requestId?: string;
  signal?: AbortSignal;
  /** Client-local decoding only, for fixed registered GET attachment reads.
   * Successful assets (including JSON files) yield Uint8Array. JSON errors
   * remain parsed JSON; requests without this mode retain existing decoding. */
  responseMode?: "bytes";
  /** Optional validation hint only. Captured operation envelope and fixed door
   * must agree with the closed native GET catalog; no caller-chosen read flag. */
  readOperationId?: BrowserRemoteReadOperationId;
}
export interface BrowserRemoteResponse {
  status: number;
  headers: Record<string, string>;
  /** Includes Uint8Array only for explicit bytes mode on an asset read. */
  body: unknown;
}
type BrowserRemoteStatus = "disconnected" | "connecting" | "connected" | "unavailable" | "revoked";
export interface BrowserRemoteState {
  readonly status: BrowserRemoteStatus;
  readonly deviceId: string | null;
  readonly bridgeId: string | null;
  readonly lastError: string | null;
}
export type BrowserRemoteDelivery = "refused" | "unknown";
export class BrowserRemoteTransportError extends Error {
  readonly code: string;
  readonly delivery: BrowserRemoteDelivery;
  constructor(code: string, delivery: BrowserRemoteDelivery) {
    super(code);
    this.code = code;
    this.delivery = delivery;
    this.name = "BrowserRemoteTransportError";
  }
}
/** Retained pairing can reconnect automatically; requests are never redispatched.
 * Explicit disconnect or confirmed401 stops reconnect. Consumers issue new reads. */
export interface BrowserRemoteTransport {
  readonly state: BrowserRemoteState;
  connect(pairing: BrowserRemotePairing, options?: { signal?: AbortSignal }): Promise<void>;
  disconnect(): void;
  subscribe(listener: (state: BrowserRemoteState) => void): () => void;
  request(input: BrowserRemoteRequest): Promise<BrowserRemoteResponse>;
}
