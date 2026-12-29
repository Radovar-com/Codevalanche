import { ArcadeError } from "../../../lib/contracts/arcade/errors.ts"
import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { arcadeIds } from "../api.ts"
import type { ArcadePack } from "./index.ts"
import { formats, validContent, type Format } from "./formats.ts"
import { erase, load, save } from "./store.ts"

type PackEntry = Pick<ArcadePack, "id" | "gameId" | "title" | "bytes"> & {
  format: Format
  sha256: string
}

function source(url: string): URL {
  if (!url) throw new ArcadeError("pack_url")
  // Only a rooted path supplied by Studio can use its existing local session.
  // Never send cookies to an external package host, even for an absolute URL
  // which happens to name this installation. No protocol-relative URL or redirect.
  if (url.startsWith("/")) {
    if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(url)) throw new ArcadeError("pack_url")
    const target = new URL(url, location.origin)
    if (target.origin !== location.origin || !/^https?:$/.test(target.protocol)) throw new ArcadeError("pack_url")
    return target
  }
  const target = new URL(url)
  const local = target.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
  if ((!local && target.protocol !== "https:") || target.username || target.password || target.hash) {
    throw new ArcadeError("pack_url")
  }
  return target
}

async function download(url: string, bytes: number, mime: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const controller = new AbortController()
  const cancel = () => controller.abort(signal?.reason)
  signal?.throwIfAborted()
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const response = await requestCodevalancheRoute(source(url), {
      timeoutMs: 120_000,
      signal: controller.signal,
      credentials: url.startsWith("/") ? "same-origin" : "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    })
    if (response.status !== 200 || !response.body) throw new ArcadeError("pack_http", response.status)
    if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== mime) {
      throw new ArcadeError("pack_mime")
    }
    const length = response.headers.get("content-length")
    if (length !== null && length !== String(bytes)) throw new ArcadeError("pack_size")
    // Bound the decoded stream too, even with no Content-Length or a lying server.
    const data = new Uint8Array(bytes)
    const reader = response.body.getReader()
    let offset = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (offset + value.byteLength > bytes) throw new ArcadeError("pack_size")
        data.set(value, offset)
        offset += value.byteLength
      }
    } finally {
      reader.releaseLock()
    }
    controller.signal.throwIfAborted()
    if (offset !== bytes) throw new ArcadeError("pack_size")
    return data.buffer
  } finally {
    controller.abort()
    signal?.removeEventListener("abort", cancel)
  }
}

async function verified(entry: PackEntry, data: ArrayBuffer): Promise<boolean> {
  if (data.byteLength !== entry.bytes) return false
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data))
  const hex = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("")
  return hex === entry.sha256 && validContent(entry.format, data)
}

// Serialize mutations of one logical pack across views. Reads see only committed blobs.
const pending = new Map<string, Promise<void>>()
async function exclusive(key: string, action: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  if (globalThis.navigator?.locks) {
    await navigator.locks.request("arcade-pack:" + key, { signal }, action)
    return
  }
  const task = (pending.get(key) ?? Promise.resolve()).then(action, action)
  pending.set(key, task)
  return task.finally(() => {
    if (pending.get(key) === task) pending.delete(key)
  })
}

// Internal factory for reviewed entries in index.ts. Never supply network metadata.
export function contentPack(catalogEntry: PackEntry, url: string): ArcadePack {
  const entry = { ...catalogEntry }
  const { id, gameId, title, bytes, format, sha256 } = entry
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || (gameId !== "all" && !arcadeIds.includes(gameId))
    || !Object.hasOwn(formats, format) || !Number.isSafeInteger(bytes) || bytes < 1
    || bytes > formats[format].limit || !/^[a-f0-9]{64}$/.test(sha256)) throw new ArcadeError("pack_catalog")
  const key = gameId + "/" + id
  const { mime } = formats[format]

  async function read(): Promise<Blob | null> {
    const value = await load(key)
    if (!(value instanceof Blob) || value.size !== bytes || value.type !== mime) return null
    return await verified(entry, await value.arrayBuffer()) ? value : null
  }

  return {
    id, gameId, title, bytes, read,
    installed: async () => (await read()) !== null,
    install: signal => exclusive(key, async () => {
      signal?.throwIfAborted()
      const current = await read()
      signal?.throwIfAborted()
      if (current) return
      const data = await download(url, bytes, mime, signal)
      signal?.throwIfAborted()
      if (!await verified(entry, data)) throw new ArcadeError("pack_integrity")
      signal?.throwIfAborted()
      await save(key, new Blob([data], { type: mime }), signal)
    }, signal),
    remove: () => exclusive(key, () => erase(key)),
  }
}
