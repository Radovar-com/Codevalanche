import { cleanup } from "../../../../lib/desktop/video/cleanup.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import type { MixLibrary, MixRecent } from "../../../../lib/desktop/video/library.ts"
import { decodeEdit, encodeEdit, ensure, projectId, projectName, summary } from "./projectCodec.ts"

type MixProjectInvoke = (request: Record<string, unknown>) => Promise<unknown>
type MixProjectHost = { codevalancheDesktop?: { windowControls?: { mixProjects?: MixProjectInvoke } } }
const chunk = 512 * 1024
const conflict = "mix_project_conflict"
// Recreating the adapter during a React render must not lose source identity.
// A newly chosen File, even one with the same name and length, cannot replace a saved source.
const sources = new WeakMap<File, Map<string, { scope: string, durationMs: number }>>()

function remember(file: File, id: string, scope: string, durationMs: number) {
  const identities = sources.get(file) ?? new Map()
  identities.set(id, { scope, durationMs })
  sources.set(file, identities)
}

function encode(bytes: Uint8Array) {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64
  if (native) return native.call(bytes)
  let binary = ""
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}
function decode(data: unknown, length: number) {
  ensure(typeof data === "string" && data.length === Math.ceil(length / 3) * 4)
  const binary = atob(data)
  ensure(binary.length === length)
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i++) bytes[i] = binary.charCodeAt(i)
  // Blobs can be backed by the browser's disk store. Do not retain all decoded arrays.
  return new Blob([bytes])
}
export function projectFields(raw: string): readonly string[] {
  const error = "mix_project_scope"
  ensure(typeof raw === "string" && raw.length <= 65_536, error)
  let fields: unknown
  try { fields = JSON.parse(raw) } catch { throw new MixError(error) }
  ensure(Array.isArray(fields) && fields.length === 5 &&
    fields.every(f => typeof f === "string" && f.trim() && !/[\p{Cc}\p{Cs}]/u.test(f)), error)
  return fields
}
export async function identity(raw: string) {
  const error = "mix_project_scope"
  const scope = JSON.stringify(projectFields(raw))
  const bytes = new TextEncoder().encode(scope)
  ensure(bytes.length <= 65_536, error)
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return { scope, key: Array.from(hash, n => n.toString(16).padStart(2, "0")).join("") }
}
function revision(value: unknown): asserts value is number {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER, conflict)
}
function record(value: unknown): Record<string, unknown> {
  ensure(value && typeof value === "object" && !Array.isArray(value))
  return value as Record<string, unknown>
}
function uuid(value: unknown) {
  ensure(typeof value === "string")
  return projectId(value).toLowerCase()
}

export function desktopProjects(rawScope: string): MixLibrary | null {
  const invoke = typeof window === "undefined" ? undefined : (window as MixProjectHost).codevalancheDesktop?.windowControls?.mixProjects
  if (typeof invoke !== "function") return null
  let bound: ReturnType<typeof identity> | undefined
  async function connect(signal?: AbortSignal) {
    signal?.throwIfAborted()
    const { scope, key } = await (bound ??= identity(rawScope))
    const send = async (op: string, fields: Record<string, unknown> = {}) => {
      // A late cancellation must not misreport an already committed save.
      if (op !== "abort") signal?.throwIfAborted()
      try {
        return await invoke!({ op, scope, ...fields })
      } catch (reason) {
        const code = reason instanceof Error ? reason.message : String(reason)
        throw new MixError(/^mix_project_[a-z_]+$/.test(code) ? code : "mix_project_unavailable")
      }
    }
    const cancel = (token: string) => cleanup("project-upload", () => send("abort", { token }))
    return { key, send, cancel }
  }

  return {
    async list(signal) {
      const { key, send } = await connect(signal)
      const rows = await send("list")
      signal?.throwIfAborted()
      ensure(Array.isArray(rows))
      return rows.map(row => summary(row, key)).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    },
    async open(rawId, signal) {
      const id = uuid(rawId)
      const { key, send, cancel } = await connect(signal)
      const data = record(await send("get", { id }))
      const token = uuid(data.token)
      try {
        const recent = summary(data.recent, key, id)
        const edit = decodeEdit(data.edit, recent.durationMs)
        ensure(typeof data.fileName === "string" && !/[\\/:]/.test(data.fileName) &&
          typeof data.lastModified === "number" && Number.isSafeInteger(data.lastModified) && data.lastModified >= 0)
        const parts: Blob[] = []
        for (let offset = 0; offset < recent.size; offset += chunk) {
          const raw = await send("read", { token, offset })
          signal?.throwIfAborted()
          parts.push(decode(raw, Math.min(chunk, recent.size - offset)))
        }
        const name = projectName(data.fileName)
        const type = /\.webm$/i.test(name) ? "video/webm" : /\.mov$/i.test(name) ? "video/quicktime" : "video/mp4"
        const file = new File(parts, name, { type, lastModified: data.lastModified })
        ensure(file.size === recent.size)
        remember(file, id, key, recent.durationMs)
        return { version: 2, ...recent, ...edit, file }
      } catch (error) {
        await cancel(token)
        throw error
      }
    },
    async save(input, signal): Promise<MixRecent> {
      const { key, send, cancel } = await connect(signal)
      const { file, history, id } = input
      const edit = encodeEdit(input)
      const name = input.name === undefined ? undefined : projectName(input.name)
      if (id !== undefined) {
        revision(input.revision)
        const target = uuid(id)
        const source = sources.get(file)?.get(target)
        ensure(source?.scope === key && source.durationMs === history.sourceDurationMs, "mix_project_source")
        const changed = await send("update", { id: target, revision: input.revision, edit, ...(name ? { name } : {}) })
        return summary(changed, key, target)
      }
      ensure(input.revision === undefined, conflict)
      const fallback = Array.from(file.name.replace(/\.[^.]+$/, "").replace(/[\p{Cc}\p{Cs}]/gu, " ").trim())
        .slice(0, 128).join("") || "Mix"
      const begin = record(await send("begin", {
        name: name ?? fallback, fileName: file.name, size: file.size,
        lastModified: file.lastModified, durationMs: history.sourceDurationMs,
      }))
      const token = uuid(begin.token)
      try {
        const created = uuid(begin.id)
        for (let offset = 0; offset < file.size; offset += chunk) {
          signal?.throwIfAborted()
          const end = Math.min(file.size, offset + chunk)
          const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer())
          signal?.throwIfAborted()
          ensure(bytes.length === end - offset, "mix_project_source")
          ensure(await send("append", { token, offset, data: encode(bytes) }) === end, "mix_project_source")
        }
        const saved = summary(await send("commit", { token, edit }), key, created)
        remember(file, created, key, saved.durationMs)
        return saved
      } catch (error) {
        await cancel(token)
        throw error
      }
    },
    async rename(rawId, expected, rawName, signal) {
      const id = uuid(rawId)
      revision(expected)
      const { key, send } = await connect(signal)
      return summary(await send("rename", { id, revision: expected, name: projectName(rawName) }), key, id)
    },
    async remove(rawId, expected, signal) {
      revision(expected)
      const { send } = await connect(signal)
      await send("delete", { id: uuid(rawId), revision: expected })
    },
  }
}
