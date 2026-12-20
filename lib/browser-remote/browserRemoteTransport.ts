import { CompanionEncryptedTransport } from "../../cloudflare/companion/transport.mjs";
import type { RelaySocket } from "../../cloudflare/companion/transport.mjs";
import { createAuthenticatedRelayChannel } from "../../cloudflare/companion/requestChannel.mjs";
import type { AuthenticatedRelayChannel } from "../../cloudflare/companion/requestChannel.mjs";
import { id } from "../../cloudflare/companion/crypto.mjs";
import { base64ToBytes, bytesToBase64, browserRemoteHash, browserRemoteRelayCryptoProvider, buildBrowserRemoteSignedHeaders, parseBrowserRemotePairingEnvelope, validateBrowserRemotePairing } from "./browserRemoteCrypto.ts";
import { BrowserRemotePairingStore } from "./browserRemotePairingStore.ts";
import type { BrowserRemotePairingVault } from "./browserRemotePairingStore.ts";
import { BrowserRemoteTransportError, BROWSER_REMOTE_READ_OPERATION_IDS } from "./browserRemoteTransportContracts.ts";
import type { BrowserRemotePairing, BrowserRemoteRequest, BrowserRemoteResponse, BrowserRemoteState, BrowserRemoteTransport } from "./browserRemoteTransportContracts.ts";

export interface BrowserRemoteTransportOptions {
  pairingStore?: BrowserRemotePairingVault;
  cryptoProvider?: Crypto;
  WebSocketImpl?: new (url: string) => RelaySocket;
  timeoutMs?: number;
  /** Reconnect channel only, never redispatch a request. Exponential ceiling30s. */
  reconnectDelayMs?: number;
}
const encoder = new TextEncoder();
const jsonType = (value: string | null) => value?.split(";")[0].trim().toLowerCase() === "application/json";
function certainWriteRefusal(response: BrowserRemoteResponse): boolean {
  // A replay refusal can mean the original write already executed. Likewise,
  // auth may be revoked mid-write, and timeout/explicit unknown is not refusal.
  if (response.status < 400 || response.status >= 500 || [401, 408, 499].includes(response.status) || !jsonType(response.headers["content-type"] ?? null)) return false;
  const body = response.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const row = body as Record<string, unknown>;
  const replayCodes = ["signature_already_used", "companion_relay_request_already_seen"];
  return row.ok === false && typeof row.error === "string" && row.error.length > 0 && !replayCodes.includes(row.error) && !(typeof row.code === "string" && replayCodes.includes(row.code)) && (row.state === undefined || row.state === "refused") && (row.delivery === undefined || row.delivery === "refused") && (row.accepted === undefined || row.accepted === false) && (row.detached === undefined || row.detached === false);
}
function decodeAuthenticatedAssetBytes(bodyBase64: string): Uint8Array {
  // Maintained authenticated channel already verifies canonical base64/16MiB.
  // Decode directly: no second envelope or duplicate large regex validation.
  const raw = atob(bodyBase64);
  if (raw.length > 16 * 1024 * 1024) throw Error("browser_remote_binary_size_unavailable");
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
const readIds = new Set<string>(BROWSER_REMOTE_READ_OPERATION_IDS);
function registeredRead(method: string, path: string, body: string): string | null {
  if (method === "GET" && /^\/mirror\/attachments\/[^/?]+\/[^/?]+$/.test(path)) return "attachments.asset.read";
  if (method !== "POST" || !body) return null;
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.operationId !== "string" || !readIds.has(row.operationId) || Object.keys(row).some(key => !["operationId", "params", "payload"].includes(key)) || row.payload !== undefined || row.params !== undefined && (!row.params || typeof row.params !== "object" || Array.isArray(row.params))) return null;
  if (path === "/companion/browser/dispatch" && !row.operationId.startsWith("attachments.")) return row.operationId;
  if (path !== "/companion/browser/attachments/read" || row.operationId !== "attachments.produced.read" || !row.params) return null;
  const params = row.params as Record<string, unknown>, relative = params.path;
  if (Object.keys(params).some(key => !["workspaceId", "path"].includes(key)) || typeof params.workspaceId !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(params.workspaceId) || params.workspaceId.includes("..") || typeof relative !== "string" || !relative || relative.length > 4096 || /^[/\\]|^[A-Za-z]:/.test(relative) || relative.includes("://") || [...relative].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || relative.split(/[/\\]/).some(part => part === "." || part === "..") || new TextEncoder().encode(body).length > 16 * 1024) return null;
  return row.operationId;
}
function capture(input: BrowserRemoteRequest): { method: "GET" | "POST"; path: string; requestId?: string; signal?: AbortSignal; responseMode?: "bytes"; isWrite: boolean; body: string; bytes: Uint8Array } {
  if (!input) throw Error("browser_remote_request_invalid");
  const method = input.method, path = input.path, requestId = input.requestId, signal = input.signal, responseMode = input.responseMode, readOperationId = input.readOperationId, payload = input.body;
  if (!["GET", "POST"].includes(method) || typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\\#\r\n\0]/.test(path) || path.length > 8192 || requestId !== undefined && !id(requestId) || method === "GET" && payload !== undefined) throw Error("browser_remote_request_invalid");
  const body = payload === undefined ? "" : JSON.stringify(payload);
  if (typeof body !== "string") throw Error("browser_remote_request_invalid");
  const read = registeredRead(method, path, body);
  if (readOperationId !== undefined && readOperationId !== read) throw Error("browser_remote_request_invalid");
  if (responseMode !== undefined && (responseMode !== "bytes" || read !== "attachments.asset.read" && read !== "attachments.produced.read")) throw Error("browser_remote_request_invalid");
  const bytes = encoder.encode(body);
  if (bytes.length > 14 * 1024 * 1024) throw Error("browser_remote_request_too_large");
  return { method, path, requestId, signal, responseMode, isWrite: method === "POST" && read === null, body, bytes };
}
class BrowserRemoteTransportClient implements BrowserRemoteTransport {
  #vault: BrowserRemotePairingVault;
  #provider: Crypto;
  #Socket: new (url: string) => RelaySocket;
  #timeout: number;
  #channel: AuthenticatedRelayChannel | null = null;
  #controller: AbortController | null = null;
  #pairing: BrowserRemotePairing | null = null;
  #revision = 0;
  #listeners = new Set<(state: BrowserRemoteState) => void>();
  #state: BrowserRemoteState = Object.freeze({ status: "disconnected", deviceId: null, bridgeId: null, lastError: null });
  #unlisten: (() => void) | null = null;
  #revoked = new Set<string>();
  #desired: BrowserRemotePairing | null = null;
  #desiredSignal: AbortSignal | undefined;
  #selection: string | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #retryDelay: number;
  #nextDelay: number;
  constructor(options: BrowserRemoteTransportOptions = {}) {
    this.#provider = options.cryptoProvider ?? globalThis.crypto;
    this.#Socket = options.WebSocketImpl ?? globalThis.WebSocket;
    this.#vault = options.pairingStore ?? new BrowserRemotePairingStore({ cryptoProvider: this.#provider });
    this.#timeout = options.timeoutMs ?? 30000;
    this.#retryDelay = options.reconnectDelayMs ?? 1000;
    this.#nextDelay = this.#retryDelay;
    if (!Number.isSafeInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 300000 || !Number.isSafeInteger(this.#retryDelay) || this.#retryDelay < 1 || this.#retryDelay > 30000 || typeof this.#Socket !== "function") throw Error("browser_remote_options_invalid");
  }
  get state(): BrowserRemoteState { return this.#state; }
  subscribe(listener: (state: BrowserRemoteState) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #publish(status: BrowserRemoteState["status"], lastError: string | null = null): void {
    const deviceId = this.#pairing?.deviceId ?? null, bridgeId = this.#pairing?.bridgeId ?? null;
    if (this.#state.status === status && this.#state.deviceId === deviceId && this.#state.bridgeId === bridgeId && this.#state.lastError === lastError) return;
    this.#state = Object.freeze({ status, deviceId, bridgeId, lastError });
    for (const listener of this.#listeners) { try { listener(this.#state); } catch { /* Observer cannot change connection authority. */ } }
  }
  #retireConnection(): void {
    ++this.#revision;
    this.#unlisten?.(); this.#unlisten = null;
    this.#controller?.abort(); this.#controller = null;
    this.#channel?.close(); this.#channel = null;
  }
  #clearRetry(): void {
    if (this.#retryTimer !== null) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }
  disconnect(): void {
    this.#clearRetry(); this.#desired = null; this.#desiredSignal = undefined; this.#selection = null;
    this.#retireConnection(); this.#pairing = null;
    this.#publish("disconnected");
  }
  #scheduleReconnect(revision: number): void {
    const pairing = this.#desired, selection = this.#selection;
    if (!pairing || !selection || revision !== this.#revision || this.#retryTimer !== null || this.#revoked.has(pairing.deviceId)) return;
    const delay = this.#nextDelay;
    this.#nextDelay = Math.min(30000, delay * 2);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (pairing === this.#desired && revision === this.#revision) void this.#attemptConnect(pairing, true).catch(() => {});
    }, delay);
  }
  async connect(input: BrowserRemotePairing, options: { signal?: AbortSignal } = {}): Promise<void> {
    let pairing: BrowserRemotePairing;
    try { pairing = validateBrowserRemotePairing(input); } catch { throw new BrowserRemoteTransportError("browser_remote_pairing_invalid", "refused"); }
    this.disconnect();
    this.#desired = pairing; this.#desiredSignal = options.signal; this.#nextDelay = this.#retryDelay;
    return this.#attemptConnect(pairing, false);
  }
  async #attemptConnect(pairing: BrowserRemotePairing, reconnect: boolean): Promise<void> {
    this.#retireConnection();
    const revision = this.#revision, controller = new AbortController();
    this.#controller = controller; this.#pairing = pairing;
    const current = () => { if (revision !== this.#revision || controller.signal.aborted || pairing !== this.#desired) throw Error("browser_remote_disconnected"); };
    const abort = () => { if (revision === this.#revision) this.disconnect(); };
    const signal = this.#desiredSignal;
    signal?.addEventListener("abort", abort, { once: true });
    this.#unlisten = () => signal?.removeEventListener("abort", abort);
    this.#publish("connecting");
    if (signal?.aborted) abort();
    const Socket = this.#Socket, notifyClose = () => {
      if (revision === this.#revision && !controller.signal.aborted) { this.#publish("unavailable", "browser_remote_channel_closed"); this.#scheduleReconnect(revision); }
    };
    class ObservedSocket extends Socket {
      constructor(url: string) { super(url); this.addEventListener("close", notifyClose, { once: true }); this.addEventListener("error", notifyClose, { once: true }); }
    }
    let opened: AuthenticatedRelayChannel | undefined;
    let channelAttempted = false;
    try {
      current();
      if (this.#revoked.has(pairing.deviceId) || await this.#vault.isRevoked(pairing.deviceId)) throw Error("browser_remote_device_revoked");
      current();
      if (!reconnect) {
        this.#selection = await this.#vault.save(pairing, { signal: controller.signal }); current();
      }
      if (this.#selection !== await this.#vault.selectionRevision(pairing.deviceId)) throw Error("browser_remote_selection_changed");
      current();
      if (!this.#selection) throw Error("browser_remote_selection_changed");
      channelAttempted = true;
      opened = await createAuthenticatedRelayChannel(new CompanionEncryptedTransport({ enabled: true, url: pairing.relay.url, roomId: pairing.relay.roomId, device: { roomId: pairing.relay.roomId, deviceId: pairing.deviceId, epoch: pairing.relay.epoch, keyKind: "device", secret: pairing.deviceSecret }, replayStore: this.#vault.replayStoreForSelection(pairing.deviceId, this.#selection), cryptoProvider: browserRemoteRelayCryptoProvider(this.#provider), WebSocketImpl: ObservedSocket }), { signal: controller.signal });
      current();
      this.#channel = opened; this.#nextDelay = this.#retryDelay; this.#clearRetry(); this.#publish("connected"); current();
    } catch (error) {
      opened?.close();
      if (revision === this.#revision) {
        controller.abort();
        const revoked = error instanceof Error && error.message === "browser_remote_device_revoked", changed = error instanceof Error && error.message === "browser_remote_selection_changed";
        if (revoked || changed) { this.#desired = null; this.#clearRetry(); this.#unlisten?.(); this.#unlisten = null; }
        if (revoked) { this.#revoked.add(pairing.deviceId); this.#pairing = null; }
        // A handshake timeout rejects before native close arrives as a task.
        // Retiring this attempt must not retire the retained connection intent.
        // The same scheduler coalesces an earlier close/error notification.
        const channelLost = channelAttempted && error instanceof Error && error.message === "relay_disconnected";
        if (channelLost && !revoked && !changed && pairing === this.#desired && !signal?.aborted) {
          this.#publish("unavailable", "browser_remote_channel_closed");
          this.#scheduleReconnect(revision);
        } else if (revoked || changed || this.#state.lastError !== "browser_remote_channel_closed") {
          // Storage/selection failures must not manufacture a broken channel.
          this.#publish(revoked ? "revoked" : "disconnected", changed ? "browser_remote_selection_changed" : "browser_remote_connect_failed");
        }
      }
      throw new BrowserRemoteTransportError("browser_remote_connect_failed", "refused");
    }
  }
  async request(input: BrowserRemoteRequest): Promise<BrowserRemoteResponse> {
    let captured: ReturnType<typeof capture>;
    try { captured = capture(input); } catch { throw new BrowserRemoteTransportError("browser_remote_request_invalid", "refused"); }
    // Capture immutable method/path/body before ANY crypto or storage await.
    const { method, path, signal } = captured, requestId = captured.requestId ?? this.#provider.randomUUID();
    const channel = this.#channel, pairing = this.#pairing, controller = this.#controller, revision = this.#revision, selection = this.#selection;
    let entered = false, claimed = false;
    const failure = (code: string) => new BrowserRemoteTransportError(code, entered && captured.isWrite ? "unknown" : "refused");
    const current = () => {
      if (!channel || !pairing || !controller || controller.signal.aborted || revision !== this.#revision || channel !== this.#channel) throw failure("browser_remote_disconnected");
      if (signal?.aborted) throw failure("browser_remote_aborted");
    };
    const authority = async () => {
      current();
      const selected = await this.#vault.load();
      current();
      if (!selected || selected.deviceId !== pairing!.deviceId || selected.deviceSecret !== pairing!.deviceSecret || JSON.stringify(selected.relay) !== JSON.stringify(pairing!.relay) || selection !== await this.#vault.selectionRevision(pairing!.deviceId)) throw failure("browser_remote_selection_changed");
      current();
    };
    try {
      current(); await authority();
      const authStamp = await this.#vault.reserveAuthStamp({ roomId: pairing!.relay.roomId, deviceId: pairing!.deviceId, epoch: pairing!.relay.epoch }, selection!);
      current();
      const headers = await buildBrowserRemoteSignedHeaders(pairing!, { method, path, body: captured.body, timestamp: authStamp }, this.#provider);
      current();
      if (captured.isWrite) {
        const captureHash = await browserRemoteHash(encoder.encode(JSON.stringify([method, path, captured.body])), this.#provider);
        current();
        await this.#vault.claimIntent(pairing!.deviceId, requestId, captureHash, authStamp);
        claimed = true;
        current();
      }
      await authority();
      const exchange = channel!.openRequest({ method, path, headers: { ...headers, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, bodyBase64: bytesToBase64(captured.bytes) }, { signal: signal ?? new AbortController().signal, timeoutMs: this.#timeout });
      entered = true;
      const reply = await exchange.response;
      current();
      const decode = (unauthorized = false): BrowserRemoteResponse => {
        const bytes = captured.responseMode === "bytes" ? decodeAuthenticatedAssetBytes(reply.bodyBase64) : base64ToBytes(reply.bodyBase64), isJson = jsonType(reply.contentType);
        let body: unknown;
        if (captured.responseMode === "bytes" && (!isJson || reply.status >= 200 && reply.status < 300)) {
          if (!reply.contentType) throw Error("browser_remote_response_type_invalid");
          body = bytes;
        } else {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          body = text;
          if (isJson) {
            try { body = text ? JSON.parse(text) as unknown : null; }
            catch (error) { if (!unauthorized) throw error; }
          }
        }
        return { status: reply.status, headers: { ...reply.responseHeaders, ...(reply.contentType !== null ? { "content-type": reply.contentType } : {}) }, body };
      };
      // The sole non-revoking 401 is the exact PC clock-refusal contract.
      // Missing/malformed/ambiguous bodies cannot exempt an auth failure.
      if (reply.status === 401) {
        let clockRefusal: BrowserRemoteResponse | undefined;
        try {
          const candidate = decode(true), body = candidate.body;
          if (jsonType(reply.contentType) && body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).sort().join(",") === "error,ok" && (body as Record<string, unknown>).ok === false && (body as Record<string, unknown>).error === "timestamp_out_of_tolerance") clockRefusal = candidate;
        } catch { /* Decode failure still retires authority below. */ }
        if (clockRefusal) {
          await authority();
          if (captured.isWrite) { await this.#vault.settleIntent(pairing!.deviceId, requestId, "refused"); current(); }
          return clockRefusal;
        }
        this.#revoked.add(pairing!.deviceId);
        this.#desired = null; this.#clearRetry(); this.#selection = null;
        const retiredRevision = ++this.#revision;
        this.#unlisten?.(); this.#unlisten = null; controller!.abort(); channel!.close(); this.#channel = null; this.#pairing = null;
        const persisted = this.#vault.revoke(pairing!.deviceId);
        this.#publish("revoked", "browser_remote_unauthorized");
        await persisted;
        if (retiredRevision !== this.#revision) throw failure("browser_remote_selection_changed");
        return decode(true);
      }
      const response = decode();
      await authority();
      // Only a certain authenticated refusal permits an explicit fresh attempt.
      // 5xx, replay, timeout and declared unknown retain the original intent.
      if (captured.isWrite && reply.status >= 200 && reply.status < 300) { await this.#vault.settleIntent(pairing!.deviceId, requestId, "accepted"); current(); }
      else if (captured.isWrite && certainWriteRefusal(response)) { await this.#vault.settleIntent(pairing!.deviceId, requestId, "refused"); current(); }
      current();
      return response;
    } catch (error) {
      if (claimed && !entered) { try { await this.#vault.settleIntent(pairing!.deviceId, requestId, "refused"); } catch { /* Preserve unknown if persistence cannot confirm refusal. */ } }
      if (error instanceof BrowserRemoteTransportError) throw error;
      const code = signal?.aborted ? "browser_remote_aborted" : error instanceof Error && error.message === "relay_request_timeout" ? "browser_remote_request_timeout" : captured.responseMode === "bytes" && error instanceof RangeError ? "browser_remote_binary_size_unavailable" : error instanceof Error && ["browser_remote_authstamp_corrupt", "browser_remote_authstamp_rollback", "browser_remote_authstamp_identity_mismatch", "browser_remote_authstamp_selection_changed", "browser_remote_authstamp_budget_exhausted", "browser_remote_intent_already_used", "browser_remote_intent_body_mismatch", "browser_remote_device_revoked", "browser_remote_binary_size_unavailable"].includes(error.message) ? error.message : "browser_remote_request_failed";
      throw failure(code);
    }
  }
}
export function createBrowserRemoteTransport(options: BrowserRemoteTransportOptions = {}): BrowserRemoteTransport {
  return new BrowserRemoteTransportClient(options);
}

/** Existing nonce-only relay enrollment; the six-digit code is never a routing credential. */
export async function pairBrowserRemote(rawEnvelope: string, deviceName: string, options: BrowserRemoteTransportOptions & { signal?: AbortSignal } = {}): Promise<BrowserRemotePairing> {
  const provider = options.cryptoProvider ?? globalThis.crypto, envelope = parseBrowserRemotePairingEnvelope(rawEnvelope);
  if (typeof deviceName !== "string" || !deviceName.trim() || deviceName.length > 64 || deviceName.includes("\0")) throw new BrowserRemoteTransportError("browser_remote_pairing_invalid", "refused");
  const vault = options.pairingStore ?? new BrowserRemotePairingStore({ cryptoProvider: provider });
  const controller = new AbortController(), abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const timeoutMs = Math.min(options.timeoutMs ?? 30000, Math.max(1, envelope.expiresAt - Date.now()));
  const timer = setTimeout(abort, timeoutMs);
  const current = () => { if (controller.signal.aborted || Date.now() >= envelope.expiresAt) throw Error("browser_remote_pairing_expired_or_aborted"); };
  let channel: AuthenticatedRelayChannel | undefined;
  try {
    current();
    channel = await createAuthenticatedRelayChannel(new CompanionEncryptedTransport({ enabled: true, url: envelope.relay.url, roomId: envelope.relay.roomId, device: { roomId: envelope.relay.roomId, deviceId: envelope.relay.pairDeviceId, epoch: envelope.relay.epoch, keyKind: "pair", secret: envelope.nonce, expiresAtMs: envelope.expiresAt }, replayStore: vault.replayStore, cryptoProvider: browserRemoteRelayCryptoProvider(provider), WebSocketImpl: options.WebSocketImpl }), { signal: controller.signal });
    current();
    const body = JSON.stringify({ nonce: envelope.nonce, name: deviceName, deviceKind: "browser" });
    const exchange = channel.openRequest({ method: "POST", path: "/pair", headers: { "content-type": "application/json" }, bodyBase64: bytesToBase64(encoder.encode(body)) }, { signal: controller.signal, timeoutMs });
    const reply = await exchange.response;
    current();
    if (reply.status !== 200 || !jsonType(reply.contentType) || reply.bodyBase64.length > 87384) throw Error("browser_remote_pairing_response_invalid");
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64ToBytes(reply.bodyBase64)));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw Error("browser_remote_pairing_response_invalid");
    const row = payload as Record<string, unknown>;
    if (row.ok !== true) throw Error("browser_remote_pairing_response_invalid");
    const pairing = validateBrowserRemotePairing({ version: 1, bridgeId: envelope.bridgeId, baseUrl: envelope.baseUrl, tlsSpkiSha256: envelope.tlsSpkiSha256, deviceId: row.deviceId, deviceSecret: row.deviceSecret, relay: row.relay });
    if (pairing.relay.url !== envelope.relay.url || pairing.relay.roomId !== envelope.relay.roomId) throw Error("browser_remote_pairing_response_invalid");
    current(); await vault.save(pairing, { signal: controller.signal }); current();
    return pairing;
  } catch { throw new BrowserRemoteTransportError("browser_remote_pairing_failed", "unknown"); }
  finally { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); controller.abort(); channel?.close(); }
}
