import type { ReplayStore } from "../../cloudflare/companion/transport.mjs";
import { id } from "../../cloudflare/companion/crypto.mjs";
import { computeBrowserRemoteAuthStamp, validateBrowserRemotePairing } from "./browserRemoteCrypto.ts";
import type { BrowserRemoteAuthStampIdentity, BrowserRemotePairing, BrowserRemoteTransport } from "./browserRemoteTransportContracts.ts";

export interface BrowserRemotePairingVault {
  readonly replayStore: ReplayStore;
  load(): Promise<BrowserRemotePairing | null>;
  /** Receipt identifies this exact committed selection, even if another tab saves next. */
  save(pairing: BrowserRemotePairing, options?: { signal?: AbortSignal }): Promise<string>;
  /** Local Forget may erase this device's intent ledger; confirmed 401 keeps it. */
  revoke(deviceId: string, options?: { forgetIntents?: boolean }): Promise<void>;
  isRevoked(deviceId: string): Promise<boolean>;
  selectionRevision(deviceId: string): Promise<string | null>;
  replayStoreForSelection(deviceId: string, revision: string): ReplayStore;
  reserveAuthStamp(identity: BrowserRemoteAuthStampIdentity, selectionRevision: string): Promise<number>;
  claimIntent(deviceId: string, requestId: string, captureHash: string, authStamp?: number): Promise<void>;
  settleIntent(deviceId: string, requestId: string, outcome: "accepted" | "refused"): Promise<void>;
}
interface EncryptedPairing {
  version: 1; deviceId: string; revision: string; nonce: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer;
}
const request = <T>(operation: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  operation.onsuccess = () => resolve(operation.result);
  operation.onerror = () => reject(Error("browser_remote_storage_failed"));
});
const aad = (deviceId: string) => new TextEncoder().encode(`Codevalanche browser pairing vault v1 ${deviceId}`);
const intentRange = () => IDBKeyRange.bound('["intent",', '["intent",\uffff');
const deviceIntentRange = (deviceId: string) => {
  const prefix = JSON.stringify(["intent", deviceId]).slice(0, -1) + ",";
  return IDBKeyRange.bound(prefix, prefix + "\uffff");
};
const REPLAY_WINDOW_MS = 10 * 60 * 1000; // Existing bridge WRITE_SIGNATURE_MEMORY_MS.
const INTENT_CAPACITY = 4096;
interface IntentRecord { captureHash: string; outcome: string; createdAt?: number; settledAt?: number; authStamp?: number; unknownAt?: number }

/** Unknown is not completion. Retain it from the latest known capture/signature
 * or conservative legacy observation; invalid metadata never earns eviction. */
export function browserRemoteUnknownIntentRetentionStart(value: unknown): number | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.outcome !== "unknown" || typeof row.captureHash !== "string" || !/^[a-f0-9]{64}$/.test(row.captureHash)) return null;
  const times: number[] = [];
  for (const field of ["createdAt", "authStamp", "unknownAt"]) {
    const time = row[field];
    if (time === undefined) continue;
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time < (field === "authStamp" ? 1 : 0)) return null;
    times.push(time);
  }
  return times.length ? Math.max(...times) : null;
}
export function isBrowserRemoteUnknownIntentExpired(value: unknown, now: number): boolean {
  const start = browserRemoteUnknownIntentRetentionStart(value);
  return Number.isSafeInteger(now) && now >= 0 && start !== null && now - start > REPLAY_WINDOW_MS;
}
export function isBrowserRemoteIntentKeyForDevice(key: unknown, deviceId: string): boolean {
  if (!id(deviceId) || typeof key !== "string") return false;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 3 && parts[0] === "intent" && parts[1] === deviceId
      && id(parts[2]) && JSON.stringify(parts) === key;
  } catch { return false; }
}
/** Same-origin encrypted vault. The persisted wrapping key is nonextractable.
 * No localStorage, plaintext credential rows, fallback-to-memory, or logging. */
export class BrowserRemotePairingStore implements BrowserRemotePairingVault {
  #factory: IDBFactory;
  #provider: Crypto;
  #databaseName: string;
  #database: Promise<IDBDatabase> | null = null;
  #closed = false;
  #now: () => number;
  #legacyCursor: string | null = null;
  #observedAuthStamps = new Map<string, number>();
  readonly replayStore: ReplayStore;
  constructor(options: { databaseName?: string; indexedDB?: IDBFactory; cryptoProvider?: Crypto; now?: () => number } = {}) {
    this.#factory = options.indexedDB ?? globalThis.indexedDB;
    this.#provider = options.cryptoProvider ?? globalThis.crypto;
    this.#databaseName = options.databaseName ?? "codevalanche-browser-remote-v1";
    this.#now = options.now ?? Date.now;
    if (!this.#factory || !this.#provider?.subtle) throw Error("browser_remote_storage_unavailable");
    this.replayStore = {
      load: (room, device, epoch, direction) => this.#counter(room, device, epoch, direction),
      save: (room, device, epoch, direction, sequence) => this.#counter(room, device, epoch, direction, sequence).then(() => {}),
    };
  }
  #open(): Promise<IDBDatabase> {
    if (this.#closed) return Promise.reject(Error("browser_remote_storage_closed"));
    this.#database ??= new Promise((resolve, reject) => {
      const operation = this.#factory.open(this.#databaseName, 3);
      operation.onupgradeneeded = () => {
        if (!operation.result.objectStoreNames.contains("vault")) operation.result.createObjectStore("vault");
        const replay = operation.result.objectStoreNames.contains("replay") ? operation.transaction!.objectStore("replay") : operation.result.createObjectStore("replay");
        if (!replay.indexNames.contains("intent-settled-at")) replay.createIndex("intent-settled-at", "settledAt");
        if (!replay.indexNames.contains("intent-unknown-at")) replay.createIndex("intent-unknown-at", "unknownAt");
      };
      operation.onsuccess = () => { const db = operation.result; db.onversionchange = () => db.close(); resolve(db); };
      operation.onerror = () => reject(Error("browser_remote_storage_failed"));
      operation.onblocked = () => reject(Error("browser_remote_storage_blocked"));
    });
    return this.#database;
  }
  async #transaction<T>(stores: string[], mode: IDBTransactionMode, action: (tx: IDBTransaction) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const db = await this.#open();
    if (this.#closed) throw Error("browser_remote_storage_closed");
    if (signal?.aborted) throw Error("browser_remote_storage_aborted");
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
      let result: T, failure: unknown;
      const abort = () => { failure = Error("browser_remote_storage_aborted"); try { tx.abort(); } catch { /* Already terminal. */ } };
      signal?.addEventListener("abort", abort, { once: true });
      const unlisten = () => signal?.removeEventListener("abort", abort);
      tx.oncomplete = () => { unlisten(); resolve(result); };
      tx.onabort = tx.onerror = () => { unlisten(); reject(failure ?? Error("browser_remote_storage_failed")); };
      void action(tx).then(value => { result = value; }, error => { failure = error; try { tx.abort(); } catch { reject(error); } });
    });
  }
  async #key(): Promise<CryptoKey> {
    const existing = await this.#transaction(["vault"], "readonly", tx => request(tx.objectStore("vault").get("wrappingKey")));
    if (existing instanceof CryptoKey) {
      if (existing.extractable || existing.algorithm.name !== "AES-GCM" || !existing.usages.includes("encrypt") || !existing.usages.includes("decrypt")) throw Error("browser_remote_vault_corrupt");
      return existing;
    }
    const generated = await this.#provider.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    // Two tabs can generate concurrently; only the transaction's winner is used.
    return this.#transaction(["vault"], "readwrite", async tx => {
      const store = tx.objectStore("vault"), winner: unknown = await request(store.get("wrappingKey"));
      if (winner instanceof CryptoKey) return winner;
      if (winner !== undefined) throw Error("browser_remote_vault_corrupt");
      await request(store.put(generated, "wrappingKey"));
      return generated;
    });
  }
  async save(input: BrowserRemotePairing, options: { signal?: AbortSignal } = {}): Promise<string> {
    if (options.signal?.aborted) throw Error("browser_remote_storage_aborted");
    const pairing = validateBrowserRemotePairing(input), key = await this.#key();
    const nonce = this.#provider.getRandomValues(new Uint8Array(12));
    const ciphertext = await this.#provider.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(pairing.deviceId), tagLength: 128 }, key, new TextEncoder().encode(JSON.stringify(pairing)));
    const row: EncryptedPairing = { version: 1, deviceId: pairing.deviceId, revision: this.#provider.randomUUID(), nonce, ciphertext };
    await this.#transaction(["vault"], "readwrite", async tx => {
      const store = tx.objectStore("vault");
      if (await request(store.get(`revoked:${pairing.deviceId}`))) throw Error("browser_remote_device_revoked");
      await request(store.put(row, "pairing"));
    }, options.signal);
    return row.revision;
  }
  async load(): Promise<BrowserRemotePairing | null> {
    const row: EncryptedPairing | undefined = await this.#transaction(["vault"], "readonly", tx => request(tx.objectStore("vault").get("pairing")));
    if (!row) return null;
    if (row.version !== 1 || !id(row.deviceId) || typeof row.revision !== "string" || !(row.nonce instanceof Uint8Array) || row.nonce.length !== 12 || !(row.ciphertext instanceof ArrayBuffer) || row.ciphertext.byteLength > 16384) throw Error("browser_remote_vault_corrupt");
    const key = await this.#key();
    let pairing: BrowserRemotePairing;
    try {
      const plaintext = await this.#provider.subtle.decrypt({ name: "AES-GCM", iv: row.nonce, additionalData: aad(row.deviceId), tagLength: 128 }, key, row.ciphertext);
      pairing = validateBrowserRemotePairing(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)));
      if (pairing.deviceId !== row.deviceId) throw Error("invalid identity");
    } catch { throw Error("browser_remote_vault_corrupt"); }
    return this.#transaction(["vault"], "readonly", async tx => {
      const store = tx.objectStore("vault"), current: EncryptedPairing | undefined = await request(store.get("pairing"));
      if (!current || current.revision !== row.revision || await request(store.get(`revoked:${row.deviceId}`))) return null;
      return pairing;
    });
  }
  async isRevoked(deviceId: string): Promise<boolean> {
    if (!id(deviceId)) throw Error("browser_remote_identity_invalid");
    return this.#transaction(["vault"], "readonly", async tx => Boolean(await request(tx.objectStore("vault").get(`revoked:${deviceId}`))));
  }
  async selectionRevision(deviceId: string): Promise<string | null> {
    if (!id(deviceId)) throw Error("browser_remote_identity_invalid");
    return this.#transaction(["vault"], "readonly", async tx => {
      const store = tx.objectStore("vault"), current: EncryptedPairing | undefined = await request(store.get("pairing"));
      if (!current || current.deviceId !== deviceId || await request(store.get(`revoked:${deviceId}`))) return null;
      if (current.version !== 1 || !id(current.revision)) throw Error("browser_remote_vault_corrupt");
      return current.revision;
    });
  }
  replayStoreForSelection(deviceId: string, revision: string): ReplayStore {
    if (!id(deviceId) || !id(revision)) throw Error("browser_remote_identity_invalid");
    const selection = { deviceId, revision };
    return {
      load: (room, device, epoch, direction) => this.#counter(room, device, epoch, direction, undefined, selection),
      save: (room, device, epoch, direction, sequence) => this.#counter(room, device, epoch, direction, sequence, selection).then(() => {}),
    };
  }
  async reserveAuthStamp(identity: BrowserRemoteAuthStampIdentity, selectionRevision: string): Promise<number> {
    if (!identity || !id(identity.roomId) || !id(identity.deviceId) || !Number.isSafeInteger(identity.epoch) || identity.epoch < 1 || !id(selectionRevision)) throw Error("browser_remote_authstamp_identity_mismatch");
    const captured = { ...identity }, selected = await this.load();
    if (!selected || selected.deviceId !== captured.deviceId || selected.relay.roomId !== captured.roomId || selected.relay.epoch !== captured.epoch) throw Error("browser_remote_authstamp_identity_mismatch");
    const context = JSON.stringify([captured.roomId, captured.deviceId, captured.epoch]);
    const key = JSON.stringify(["authstamp", captured.roomId, captured.deviceId, captured.epoch]);
    const next = await this.#transaction(["vault", "replay"], "readwrite", async tx => {
      const vault = tx.objectStore("vault"), current: EncryptedPairing | undefined = await request(vault.get("pairing"));
      if (!current || current.deviceId !== captured.deviceId || current.revision !== selectionRevision) throw Error("browser_remote_authstamp_selection_changed");
      if (await request(vault.get(`revoked:${captured.deviceId}`))) throw Error("browser_remote_device_revoked");
      const replay = tx.objectStore("replay"), stored: unknown = await request(replay.get(key));
      let previous = 0;
      if (stored !== undefined) {
        if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw Error("browser_remote_authstamp_corrupt");
        const record = stored as Record<string, unknown>;
        if (Object.keys(record).sort().join(",") !== "identity,timestamp,version" || record.version !== 1 || record.identity !== context || typeof record.timestamp !== "number" || !Number.isSafeInteger(record.timestamp) || record.timestamp <= 0) throw Error("browser_remote_authstamp_corrupt");
        previous = record.timestamp;
      }
      // An observed regression is corruption; no claim of cryptographic rollback
      // detection after a complete origin/profile restore is made here.
      if (previous < (this.#observedAuthStamps.get(key) ?? 0)) throw Error("browser_remote_authstamp_rollback");
      const stamp = computeBrowserRemoteAuthStamp(this.#now(), previous);
      await request(replay.put({ version: 1, identity: context, timestamp: stamp }, key));
      return stamp;
    });
    this.#observedAuthStamps.set(key, Math.max(this.#observedAuthStamps.get(key) ?? 0, next));
    return next;
  }
  async revoke(deviceId: string, options: { forgetIntents?: boolean } = {}): Promise<void> {
    if (!id(deviceId)) throw Error("browser_remote_identity_invalid");
    const forgetIntents = options.forgetIntents === true;
    await this.#transaction(forgetIntents ? ["vault", "replay"] : ["vault"], "readwrite", async tx => {
      const store = tx.objectStore("vault");
      await request(store.put(true, `revoked:${deviceId}`));
      const current: EncryptedPairing | undefined = await request(store.get("pairing"));
      if (current?.deviceId === deviceId) await request(store.delete("pairing"));
      if (forgetIntents) {
        await new Promise<void>((resolve, reject) => {
          const operation = tx.objectStore("replay").openCursor(deviceIntentRange(deviceId));
          operation.onerror = () => reject(Error("browser_remote_storage_failed"));
          operation.onsuccess = () => {
            const cursor = operation.result;
            if (!cursor) { resolve(); return; }
            if (isBrowserRemoteIntentKeyForDevice(cursor.primaryKey, deviceId)) cursor.delete();
            cursor.continue();
          };
        });
      }
    });
  }
  async claimIntent(deviceId: string, requestId: string, captureHash: string, authStamp?: number): Promise<void> {
    if (!id(deviceId) || !id(requestId) || !/^[a-f0-9]{64}$/.test(captureHash)) throw Error("browser_remote_intent_invalid");
    if (authStamp !== undefined && (!Number.isSafeInteger(authStamp) || authStamp <= 0)) throw Error("browser_remote_authstamp_corrupt");
    await this.pruneSettledIntents();
    await this.#transaction(["vault", "replay"], "readwrite", async tx => {
      if (await request(tx.objectStore("vault").get(`revoked:${deviceId}`))) throw Error("browser_remote_device_revoked");
      const store = tx.objectStore("replay"), key = JSON.stringify(["intent", deviceId, requestId]);
      const previous: IntentRecord | undefined = await request(store.get(key));
      if (previous && previous.captureHash !== captureHash) throw Error("browser_remote_intent_body_mismatch");
      if (previous && previous.outcome !== "refused") throw Error("browser_remote_intent_already_used");
      if (!previous && await request(store.count(intentRange())) >= INTENT_CAPACITY) throw Error("browser_remote_intent_capacity");
      const createdAt = this.#now();
      if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw Error("browser_remote_intent_clock_invalid");
      // Durable unknown BEFORE transmission. A tab crash cannot make it
      // retryable during signature retention; cleanup never redispatches it.
      await request(store.put({ captureHash, outcome: "unknown", createdAt, unknownAt: Math.max(createdAt, authStamp ?? createdAt), ...(authStamp === undefined ? {} : { authStamp }) }, key));
    });
  }
  async settleIntent(deviceId: string, requestId: string, outcome: "accepted" | "refused"): Promise<void> {
    await this.#transaction(["replay"], "readwrite", async tx => {
      const store = tx.objectStore("replay"), key = JSON.stringify(["intent", deviceId, requestId]);
      const previous: IntentRecord | undefined = await request(store.get(key));
      if (!previous || previous.outcome !== "unknown") throw Error("browser_remote_intent_invalid");
      const settled: IntentRecord = { ...previous, outcome, settledAt: this.#now() };
      delete settled.unknownAt;
      await request(store.put(settled, key));
    });
  }
  async pruneSettledIntents(limit = 64): Promise<{ deleted: number; scanned: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw Error("browser_remote_intent_cleanup_invalid");
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) throw Error("browser_remote_intent_clock_invalid");
    return this.#transaction(["replay"], "readwrite", async tx => {
      const store = tx.objectStore("replay"); let deleted = 0, scanned = 0;
      await new Promise<void>((resolve, reject) => {
        const operation = store.index("intent-settled-at").openCursor(IDBKeyRange.upperBound(now - REPLAY_WINDOW_MS, true));
        operation.onerror = () => reject(Error("browser_remote_storage_failed"));
        operation.onsuccess = () => {
          const cursor = operation.result;
          if (!cursor || scanned >= limit) { resolve(); return; }
          scanned++;
          const value = cursor.value as IntentRecord;
          if (typeof cursor.primaryKey === "string" && cursor.primaryKey.startsWith('["intent",') && ["accepted", "refused"].includes(value.outcome) && Number.isSafeInteger(value.settledAt)) { cursor.delete(); deleted++; }
          cursor.continue();
        };
      });
      let unknownScanned = 0;
      await new Promise<void>((resolve, reject) => {
        const operation = store.index("intent-unknown-at").openCursor(IDBKeyRange.upperBound(now - REPLAY_WINDOW_MS, true));
        operation.onerror = () => reject(Error("browser_remote_storage_failed"));
        operation.onsuccess = () => {
          const cursor = operation.result;
          if (!cursor || unknownScanned >= limit) { resolve(); return; }
          unknownScanned++;
          if (typeof cursor.primaryKey === "string" && cursor.primaryKey.startsWith('["intent",') && isBrowserRemoteUnknownIntentExpired(cursor.value, now)) { cursor.delete(); deleted++; }
          cursor.continue();
        };
      });
      // Legacy settled rows lack a time. Start a conservative retention window
      // when observed, never infer when they finished. Legacy unknown rows use
      // capture/signature time, or start retention on observation if undated.
      let legacyScanned = 0;
      await new Promise<void>((resolve, reject) => {
        const range = this.#legacyCursor === null ? intentRange() : IDBKeyRange.bound(this.#legacyCursor, '["intent",\uffff', true);
        const operation = store.openCursor(range);
        operation.onerror = () => reject(Error("browser_remote_storage_failed"));
        operation.onsuccess = () => {
          const cursor = operation.result;
          if (!cursor) { this.#legacyCursor = null; resolve(); return; }
          if (legacyScanned >= limit) { resolve(); return; }
          legacyScanned++; this.#legacyCursor = String(cursor.key);
          const value = cursor.value as IntentRecord;
          if (["accepted", "refused"].includes(value.outcome) && value.settledAt === undefined) cursor.update({ ...value, settledAt: now });
          if (value.outcome === "unknown") {
            const retention = browserRemoteUnknownIntentRetentionStart(value);
            if (isBrowserRemoteUnknownIntentExpired(value, now)) { cursor.delete(); deleted++; }
            else if (retention !== null && value.unknownAt !== retention) cursor.update({ ...value, unknownAt: retention });
            else if (value.createdAt === undefined && value.authStamp === undefined && value.unknownAt === undefined && /^[a-f0-9]{64}$/.test(value.captureHash)) cursor.update({ ...value, unknownAt: now });
          }
          cursor.continue();
        };
      });
      return { deleted, scanned: scanned + unknownScanned + legacyScanned };
    });
  }
  async #counter(room: string, device: string, epoch: number, direction: string, sequence?: number, selection?: { deviceId: string; revision: string }): Promise<number> {
    if (!id(room) || !id(device) || !Number.isSafeInteger(epoch) || epoch < 1 || !["phone_to_desktop", "desktop_to_phone"].includes(direction) || sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence < 1)) throw Error("browser_remote_counter_invalid");
    return this.#transaction(["vault", "replay"], sequence === undefined ? "readonly" : "readwrite", async tx => {
      if (selection) {
        const current: EncryptedPairing | undefined = await request(tx.objectStore("vault").get("pairing"));
        if (device !== selection.deviceId || current?.deviceId !== device || current.revision !== selection.revision) throw Error("browser_remote_selection_changed");
      }
      if (await request(tx.objectStore("vault").get(`revoked:${device}`))) throw Error("browser_remote_device_revoked");
      const store = tx.objectStore("replay"), scope = JSON.stringify([room, device, epoch, direction]);
      const stored: unknown = await request(store.get(scope)), previous = stored === undefined ? 0 : stored;
      if (typeof previous !== "number" || !Number.isSafeInteger(previous) || previous < 0) throw Error("browser_remote_counter_invalid");
      if (sequence === undefined) return previous;
      if (sequence <= previous) throw Error("browser_remote_counter_regression");
      await request(store.put(sequence, scope));
      return sequence;
    });
  }
  async close(): Promise<void> {
    this.#closed = true;
    const db = await this.#database;
    db?.close();
  }
}

function clearBrowserRemoteViewerDataForPc(storage: Pick<Storage, "length" | "key" | "removeItem">, bridgeId: string): number {
  if (!/^[a-f0-9]{16}$/.test(bridgeId)) throw Error("browser_remote_forget_identity_invalid");
  const prefix = "codevalanche-browser-viewer:v1:", keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const split = key.lastIndexOf("]:");
    if (split < prefix.length) continue;
    try {
      const scope: unknown = JSON.parse(key.slice(prefix.length, split + 1));
      if (Array.isArray(scope) && scope.length === 3 && scope.every(value => typeof value === "string") && scope[0] === bridgeId) keys.push(key);
    } catch { /* Unrelated malformed storage is not authority to erase it. */ }
  }
  for (const key of keys) storage.removeItem(key);
  return keys.length;
}
/** Local user erasure only. This PC's intent ledger is erased with its local
 * revocation; frame/authstamp replay state and all other PCs stay. */
export async function forgetBrowserRemotePc(input: { transport: BrowserRemoteTransport; vault: BrowserRemotePairingVault; storage: Pick<Storage, "length" | "key" | "removeItem">; deviceId: string; bridgeId: string }): Promise<{ removedViewerKeys: number }> {
  if (!id(input.deviceId) || !/^[a-f0-9]{16}$/.test(input.bridgeId)) throw Error("browser_remote_forget_identity_invalid");
  const pairing = await input.vault.load(), state = input.transport.state;
  if (pairing && (pairing.deviceId !== input.deviceId || pairing.bridgeId !== input.bridgeId) || state.deviceId !== null && state.deviceId !== input.deviceId || state.bridgeId !== null && state.bridgeId !== input.bridgeId) throw Error("browser_remote_forget_selection_changed");
  input.transport.disconnect();
  await input.vault.revoke(input.deviceId, { forgetIntents: true });
  return { removedViewerKeys: clearBrowserRemoteViewerDataForPc(input.storage, input.bridgeId) };
}
