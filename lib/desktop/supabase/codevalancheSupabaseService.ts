import { boundedSupabaseFetch } from "./codevalancheSupabaseTransport.ts"
import { createHash, randomUUID } from "node:crypto"
import { readFile, realpath } from "node:fs/promises"
import { existsSync } from "node:fs"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { wrapCodevalancheUntrustedData } from "../../agent/codevalancheUntrustedDataEnvelope.ts"
import { createCodevalancheOutboundFetch } from "../../runtime/codevalancheOutboundHttpClient.ts"
import { ensureCodevalancheConnectorAccessToken } from "../codevalancheDesktopConnectorService.ts"
import { clearSupabaseBindings, file, lock, results } from "./codevalancheSupabaseBindingStore.ts"
import { withCodevalancheConnectorLock } from "../codevalancheDesktopConnectorStore.ts"
import {
  resolveCodevalancheSecretProtector,
  type CodevalancheSecretProtector,
} from "../codevalancheDesktopSecretAtRest.ts"

export type SupabaseProject = Readonly<{ id: string; name: string }>
export type SupabaseBinding = Readonly<{ project: SupabaseProject; allowChanges: boolean; revision: string }>
type SupabaseChange = Readonly<{ project: SupabaseProject; query: string; migrationName?: string }>
export type SupabaseDeps = Readonly<{
  env?: NodeJS.ProcessEnv
  secretProtector?: CodevalancheSecretProtector | null
  endpoint?: string
  accessToken?: () => Promise<{ kind: string; accessToken?: string }>
  confirm?: (change: SupabaseChange) => Promise<boolean>
  authority?: {expected:string;read:()=>Promise<string|null>}
  onDispatch?: () => void
  signal?: AbortSignal
}>
export { clearSupabaseBindings }
const ENDPOINT = "https://mcp.supabase.com/mcp"
const PREVIEW_LIMIT = 12_000
const RESULT_LIMIT = 1_048_576
export function supabaseEncryptionAvailable(deps: SupabaseDeps = {}): boolean {
  return Boolean(
    deps.secretProtector !== undefined ? deps.secretProtector : resolveCodevalancheSecretProtector(deps.env),
  )
}
export function supabaseToolsAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return existsSync(file({ env })) && supabaseEncryptionAvailable({ env })
  } catch {
    return false
  }
}
async function folderKey(folder: string): Promise<string> {
  const canonical = await realpath(folder)
  return createHash("sha256")
    .update(process.platform === "win32" ? canonical.toLowerCase() : canonical)
    .digest("hex")
}
async function bindings(deps: SupabaseDeps): Promise<Record<string, SupabaseBinding>> {
  try {
    const value: unknown = JSON.parse(await readFile(file(deps), "utf8"))
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error()
    for (const [key, entry] of Object.entries(value)) {
      const b = entry as SupabaseBinding
      if (
        !/^[a-f0-9]{64}$/.test(key) ||
        !b ||
        !b.project ||
        !/^[a-z0-9]{20}$/.test(b.project.id) ||
        typeof b.project.name !== "string" ||
        typeof b.allowChanges !== "boolean" ||
        typeof b.revision !== "string"
      )
        throw new Error()
    }
    return value as Record<string, SupabaseBinding>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw new Error("supabase_storage_unavailable")
  }
}
export async function readSupabaseBinding(folder: string, deps: SupabaseDeps = {}): Promise<SupabaseBinding | null> {
  return (await bindings(deps))[await folderKey(folder)] ?? null
}
async function token(deps: SupabaseDeps): Promise<string> {
  if (!supabaseEncryptionAvailable(deps)) throw new Error("supabase_encryption_unavailable")
  const value = await (deps.accessToken
    ? deps.accessToken()
    : ensureCodevalancheConnectorAccessToken("supabase", { env: deps.env, secretProtector: deps.secretProtector }))
  if (value.kind !== "ok" || !value.accessToken) throw new Error("supabase_sign_in_again")
  return value.accessToken
}
async function assertConnectionAuthority(deps: SupabaseDeps) {
  if (deps.authority && await deps.authority.read() !== deps.authority.expected) throw new Error("supabase_connection_changed")
}
type McpResult = Awaited<ReturnType<Client["callTool"]>>
async function call(
  tool: string,
  args: Record<string, unknown>,
  binding: SupabaseBinding | null,
  readOnly: boolean,
  deps: SupabaseDeps,
  dispatch?: (send: () => Promise<McpResult>) => Promise<McpResult>,
): Promise<string> {
  await assertConnectionAuthority(deps)
  const credential = await token(deps)
  await assertConnectionAuthority(deps)
  const url = new URL(deps.endpoint ?? ENDPOINT)
  url.searchParams.set("read_only", String(readOnly))
  url.searchParams.set("features", binding ? "database" : "account")
  if (binding) url.searchParams.set("project_ref", binding.project.id)
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${credential}` }, redirect: "error" },
    fetch: boundedSupabaseFetch(
      deps.endpoint ? globalThis.fetch : (createCodevalancheOutboundFetch("identity_admin") as typeof fetch),
    ),
  })
  const client = new Client({ name: "Codevalanche", version: "1.0.0" })
  try {
    await client.connect(transport, { signal: deps.signal, timeout: 20_000 })
    const send = () =>
      client.callTool({ name: tool, arguments: args }, undefined, { signal: deps.signal, timeout: 60_000 })
    const result = dispatch ? await dispatch(send) : await send()
    if (result.isError) throw new Error("supabase_request_failed")
    const text = JSON.stringify(result.content)
    if (Buffer.byteLength(text) > RESULT_LIMIT) throw new Error("supabase_result_too_large")
    return text.split(credential).join("[REDACTED]")
  } catch (error) {
    const status = (error as { code?: number }).code
    if (status === 401 || status === 403) throw new Error("supabase_sign_in_again")
    if (error instanceof Error && /^supabase_/.test(error.message)) throw error
    throw new Error("supabase_request_failed")
  } finally {
    await client.close().catch(() => undefined)
  }
}
export async function executeSupabaseTool(
  input: { folder: string; tool: string; arguments: Record<string, unknown> },
  deps: SupabaseDeps = {},
) {
  const binding = await readSupabaseBinding(input.folder, deps)
  if (!binding) throw new Error("supabase_choose_project")
  const args = structuredClone(input.arguments)
  const change = input.tool === "supabase_change"
  const allowed =
    input.tool === "supabase_list_tables"
      ? ["schemas"]
      : change
        ? ["query", "migrationName"]
        : input.tool === "supabase_query"
          ? ["query"]
          : []
  if (!allowed.length || Object.keys(args).some((key) => !allowed.includes(key)))
    throw new Error("supabase_invalid_arguments")
  if (
    input.tool !== "supabase_list_tables" &&
    (typeof args.query !== "string" || !args.query.trim() || args.query.length > 64_000)
  )
    throw new Error("supabase_invalid_arguments")
  if (
    args.schemas !== undefined &&
    (!Array.isArray(args.schemas) ||
      args.schemas.length > 20 ||
      args.schemas.some((s) => typeof s !== "string" || s.length > 128))
  )
    throw new Error("supabase_invalid_arguments")
  if (
    args.migrationName !== undefined &&
    (typeof args.migrationName !== "string" || !/^[a-z][a-z0-9_]{0,100}$/.test(args.migrationName))
  )
    throw new Error("supabase_invalid_arguments")
  if (change) {
    if (!binding.allowChanges) throw new Error("supabase_changes_disabled")
    if (!deps.confirm) throw new Error("supabase_confirmation_required")
    const request = Object.freeze({
      project: Object.freeze({ ...binding.project }),
      query: args.query as string,
      ...(args.migrationName ? { migrationName: args.migrationName as string } : {}),
    })
    if (!(await deps.confirm(request))) throw new Error("supabase_change_denied")
  }
  const tool =
    input.tool === "supabase_list_tables" ? "list_tables" : args.migrationName ? "apply_migration" : "execute_sql"
  const parameters =
    input.tool === "supabase_list_tables"
      ? args
      : { query: args.query, ...(args.migrationName ? { name: args.migrationName } : {}) }
  const text = await call(tool, parameters, binding, !change, deps, (send) =>
    withCodevalancheConnectorLock("connector:supabase", () => lock(deps, async () => {
      deps.signal?.throwIfAborted()
      await assertConnectionAuthority(deps)
      const fresh = await readSupabaseBinding(input.folder, deps)
      if (
        !fresh ||
        fresh.revision !== binding.revision ||
        fresh.project.id !== binding.project.id ||
        (change && !fresh.allowChanges)
      )
        throw new Error("supabase_project_changed")
      deps.onDispatch?.()
      return send()
    })),
  )
  let localResultId: string | undefined
  if (text.length > PREVIEW_LIMIT) {
    for (const [id, r] of results()) if (r.expires < Date.now()) results().delete(id)
    while (results().size >= 20) results().delete(results().keys().next().value!)
    localResultId = randomUUID()
    results().set(localResultId, {
      profile: file(deps),
      folder: await folderKey(input.folder),
      revision: binding.revision,
      text,
      expires: Date.now() + 30 * 60_000,
    })
  }
  return {
    content: [
      {
        type: "text" as const,
        text: wrapCodevalancheUntrustedData({
          source: `Supabase: ${binding.project.name}`,
          content:
            text.slice(0, PREVIEW_LIMIT) +
            (localResultId ? "\n[Truncated. The user can view the full result locally in Connected services.]" : ""),
        }),
      },
    ],
    ...(localResultId ? { localResultId } : {}),
  }
}
