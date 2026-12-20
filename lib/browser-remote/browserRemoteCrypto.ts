import { id, validateCryptoProvider } from "../../cloudflare/companion/crypto.mjs";
import type { CryptoProvider } from "../../cloudflare/companion/crypto.mjs";
import type { BrowserRemotePairing } from "./browserRemoteTransportContracts.ts";

// Use the maintained endpoint protocol, including its framing/AAD/limits.
export { deriveCredentials, seal, open, fragment, Reassembler } from "../../cloudflare/companion/crypto.mjs";

const encoder = new TextEncoder();
/** Authentication freshness in the existing timestamp field, not a wire nonce.
 * The client budget is strictly smaller than the unchanged server skew window. */
export function computeBrowserRemoteAuthStamp(now: number, previous: number): number {
  if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(previous) || previous < 0) throw Error("browser_remote_authstamp_corrupt");
  const next = Math.max(now, previous + 1);
  if (!Number.isSafeInteger(next) || next <= 0) throw Error("browser_remote_authstamp_corrupt");
  if (next - now > 5000) throw Error("browser_remote_authstamp_budget_exhausted");
  return next;
}
export async function browserRemoteHash(bytes: Uint8Array<ArrayBuffer>, provider: Crypto = globalThis.crypto): Promise<string> {
  return Array.from(new Uint8Array(await provider.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
}
/** Maintained RN shim narrows CryptoKey.extractable to literal false and omits
 * native overloads. The current endpoint always imports/derives false keys;
 * native WebCrypto satisfies that runtime contract (qualified in Chrome). */
export function browserRemoteRelayCryptoProvider(provider: Crypto): CryptoProvider {
  return validateCryptoProvider(provider as unknown as CryptoProvider);
}
export function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}
export function base64ToBytes(value: string): Uint8Array {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw Error("browser_remote_bytes_invalid");
  const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
  if (bytesToBase64(bytes) !== value) throw Error("browser_remote_bytes_invalid");
  return bytes;
}
export async function buildBrowserRemoteSignedHeaders(
  pairing: Pick<BrowserRemotePairing, "deviceId" | "deviceSecret">,
  input: { method: "GET" | "POST"; path: string; timestamp: number; body?: string },
  provider: Crypto = globalThis.crypto,
): Promise<Record<string, string>> {
  if (!id(pairing.deviceId) || !/^[a-f0-9]{64}$/.test(pairing.deviceSecret) || !Number.isSafeInteger(input.timestamp) || input.timestamp < 0) throw Error("browser_remote_signing_invalid");
  const bodyHash = await browserRemoteHash(encoder.encode(input.body ?? ""), provider);
  const payload = `${input.method}\n${input.path}\n${input.timestamp}\n${bodyHash}`;
  // Existing bridge createHmac takes ASCII hexadecimal, NOT decoded secret bytes.
  const key = await provider.subtle.importKey("raw", encoder.encode(pairing.deviceSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await provider.subtle.sign("HMAC", key, encoder.encode(payload)));
  return {
    "x-codevalanche-device-id": pairing.deviceId,
    "x-codevalanche-device-timestamp": String(input.timestamp),
    "x-codevalanche-device-signature": Array.from(signature, b => b.toString(16).padStart(2, "0")).join(""),
  };
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, fields: string[]): boolean {
  return Object.keys(value).sort().join(",") === fields.sort().join(",");
}
function origin(value: unknown): string {
  if (typeof value !== "string") throw Error("browser_remote_identity_invalid");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || value !== url.origin) throw Error("browser_remote_identity_invalid");
  return url.origin;
}
function pinIdentity(value: unknown): { pin: string; bridgeId: string } {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) throw Error("browser_remote_identity_invalid");
  const pin = value.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "") + "=";
  const bytes = base64ToBytes(pin);
  if (bytes.length !== 32) throw Error("browser_remote_identity_invalid");
  return { pin, bridgeId: Array.from(bytes.subarray(0, 8), b => b.toString(16).padStart(2, "0")).join("") };
}
function relay(value: unknown, qr = false): BrowserRemotePairing["relay"] & { pairDeviceId?: string } {
  if (!record(value) || !exact(value, qr ? ["v", "url", "roomId", "epoch", "pairDeviceId"] : ["v", "url", "roomId", "epoch"]) || value.v !== 1 || !id(value.roomId) || typeof value.url !== "string" || value.url.length > 2048 || !Number.isSafeInteger(value.epoch) || (value.epoch as number) < 1 || qr && !id(value.pairDeviceId)) throw Error("browser_remote_relay_invalid");
  const url = new URL(value.url);
  if (url.protocol !== "wss:" || url.username || url.password || url.search || value.url.includes("#") || url.pathname !== `/v1/companion-relay/${value.roomId}` || url.href !== value.url) throw Error("browser_remote_relay_invalid");
  return { v: 1, url: value.url, roomId: value.roomId, epoch: value.epoch as number, ...(qr ? { pairDeviceId: value.pairDeviceId as string } : {}) };
}
export function validateBrowserRemotePairing(value: unknown): BrowserRemotePairing {
  if (!record(value) || !exact(value, ["version", "bridgeId", "baseUrl", "tlsSpkiSha256", "deviceId", "deviceSecret", "relay"]) || value.version !== 1 || !id(value.deviceId) || typeof value.deviceSecret !== "string" || !/^[a-f0-9]{64}$/.test(value.deviceSecret)) throw Error("browser_remote_pairing_invalid");
  const identity = pinIdentity(value.tlsSpkiSha256);
  if (value.bridgeId !== identity.bridgeId) throw Error("browser_remote_identity_invalid");
  return { version: 1, bridgeId: identity.bridgeId, baseUrl: origin(value.baseUrl), tlsSpkiSha256: identity.pin, deviceId: value.deviceId, deviceSecret: value.deviceSecret, relay: relay(value.relay) };
}
export interface BrowserRemotePairingEnvelope {
  bridgeId: string; baseUrl: string; tlsSpkiSha256: string; nonce: string; expiresAt: number;
  relay: BrowserRemotePairing["relay"] & { pairDeviceId: string };
}
/** Raw v3 desktop envelope only. Pairing secrets never need a browser URL. */
export function parseBrowserRemotePairingEnvelope(raw: string, now = Date.now()): BrowserRemotePairingEnvelope {
  try {
  if (typeof raw !== "string" || raw.length > 16384) throw Error("browser_remote_envelope_invalid");
  const value: unknown = JSON.parse(raw);
  if (!record(value) || value.v !== 3 || typeof value.code !== "string" || !/^\d{6}$/.test(value.code) || typeof value.nonce !== "string" || !/^[a-f0-9]{64}$/.test(value.nonce) || !Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) <= now || !record(value.tls) || !Array.isArray(value.endpoints) || !value.endpoints.length) throw Error("browser_remote_envelope_invalid");
  const identity = pinIdentity(value.tls.spkiSha256);
  if (value.bridgeId !== identity.bridgeId) throw Error("browser_remote_identity_invalid");
  const endpoints = value.endpoints.map(endpoint => {
    if (typeof endpoint !== "string") throw Error("browser_remote_identity_invalid");
    const url = new URL(endpoint);
    return origin(endpoint.endsWith("/") ? endpoint.slice(0, -1) : endpoint) === url.origin ? url.origin : origin(endpoint);
  });
  return { bridgeId: identity.bridgeId, baseUrl: endpoints[0], tlsSpkiSha256: identity.pin, nonce: value.nonce, expiresAt: value.expiresAt as number, relay: relay(value.relay, true) as BrowserRemotePairingEnvelope["relay"] };
  } catch { throw Error("browser_remote_envelope_invalid"); }
}
