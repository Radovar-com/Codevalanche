import { createHash } from "node:crypto"
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath } from "node:fs/promises"
import { createExclusiveFile } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { brotliDecompressSync } from "node:zlib"
import { codevalancheAcpArchivePath, extractCodevalancheAcpArchive } from "./codevalancheAcpArchive.ts"
import { createCodevalancheOutboundFetch } from "../runtime/codevalancheOutboundHttpClient.ts"

/** Server-selected vendor pin. A request body or a locally computed digest is not publisher provenance. */
export type CodevalancheDedicatedAgentArtifact = {
  agentId: string; version: string; source: string; publisherManifest: string
  format: "zip" | "tar" | "file"; command: string; args: readonly string[]
  /** Official npm platform archives may contain the unchanged executable compressed with Brotli. */
  compressedCommand?: string
  checksum: { algorithm: "sha256" | "sha512"; hex: string }
}
const MAX_BYTES = 512 * 1024 * 1024
const validUrl = (value: string) => { try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.hash } catch { return false } }

/** A saved descriptor does not attest today's bytes. Called again immediately before each dedicated process starts. */
export async function assertCodevalancheDedicatedAgentExecutable(input: {
  profileRoot: string; command: string; args?: readonly string[]; installation: Record<string, unknown> | null
}): Promise<void> {
  try {
    if (!input.installation || input.installation.command !== input.command || typeof input.installation.executableSha256 !== "string"
      || !/^[a-f0-9]{64}$/u.test(input.installation.executableSha256)) throw new Error()
    const script = input.installation.distribution === "npx"
    const executable = script ? input.args?.[0] : input.command
    if (typeof executable !== "string" || script && (input.command !== process.execPath || !Array.isArray(input.installation.args) || executable !== input.installation.args[0])) throw new Error()
    const root = path.join(input.profileRoot, "acp-installs"), relative = path.relative(root, executable)
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new Error()
    const stat = await lstat(executable)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || path.relative(root, await realpath(executable)) !== relative
      || createHash("sha256").update(await readFile(executable)).digest("hex") !== input.installation.executableSha256) throw new Error()
  } catch { throw new Error("acp_installation_changed") }
}

/** Reuses the shipped archive extractor and owned immutable installation directories; runs no installer code. */
export async function installCodevalancheDedicatedAgentArtifact(input: {
  root: string; artifact: CodevalancheDedicatedAgentArtifact; fetchImpl?: typeof fetch
}) {
  const pin = input.artifact, digest = pin?.checksum
  if (!path.isAbsolute(input.root) || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(pin?.agentId ?? "")
    || !/^[0-9][A-Za-z0-9.+_-]{0,127}$/u.test(pin?.version ?? "") || !validUrl(pin.source) || !validUrl(pin.publisherManifest)
    || !["zip", "tar", "file"].includes(pin.format) || !Array.isArray(pin.args) || pin.args.length > 256
    || pin.args.some(arg => typeof arg !== "string" || arg.length > 16_384 || arg.includes("\0"))
    || (pin.compressedCommand !== undefined && (pin.format === "file" || pin.compressedCommand !== pin.command + ".br"))
    || !digest || !["sha256", "sha512"].includes(digest.algorithm)
    || !new RegExp("^[a-fA-F0-9]{" + (digest.algorithm === "sha256" ? 64 : 128) + "}$", "u").test(digest.hex)) throw new Error("dedicated_agent_artifact_invalid")
  codevalancheAcpArchivePath(input.root, pin.command)
  const response = await (input.fetchImpl ?? createCodevalancheOutboundFetch("artifact_download"))(pin.source,
    { redirect: "follow", signal: AbortSignal.timeout(120_000) })
  if (!response.ok || !response.body) throw new Error("dedicated_agent_download_failed")
  const reader = response.body.getReader(), parts: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error("dedicated_agent_download_too_large")
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) throw new Error("dedicated_agent_download_too_large")
      parts.push(part.value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  const bytes = Buffer.concat(parts)
  if (createHash(digest.algorithm).update(bytes).digest("hex") !== digest.hex.toLowerCase()) throw new Error("dedicated_agent_integrity_mismatch")
  await mkdir(input.root, { recursive: true, mode: 0o700 })
  if ((await lstat(input.root)).isSymbolicLink()) throw new Error("dedicated_agent_managed_root_required")
  const root = await mkdtemp(path.join(await realpath(input.root), pin.agentId + "-" + pin.version + "-"))
  const command = codevalancheAcpArchivePath(root, pin.command)
  if (pin.format === "file") {
    await mkdir(path.dirname(command), { recursive: true, mode: 0o700 })
    await createExclusiveFile(command, bytes, { mode: 0o600 })
  } else {
    const file = path.join(root, ".downloaded-artifact")
    await createExclusiveFile(file, bytes, { mode: 0o600 })
    await extractCodevalancheAcpArchive({ bytes, file, root, kind: pin.format })
  }
  if (pin.compressedCommand) {
    const compressed = codevalancheAcpArchivePath(root, pin.compressedCommand)
    try {
      const original = brotliDecompressSync(await readFile(compressed), { maxOutputLength: MAX_BYTES })
      await createExclusiveFile(command, original, { mode: 0o600 })
    } catch { throw new Error("dedicated_agent_artifact_invalid") }
  }
  const stat = await lstat(command)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || path.relative(root, await realpath(command)) !== path.relative(root, command)) throw new Error("dedicated_agent_artifact_invalid")
  await chmod(command, 0o700)
  const installation = { root, command, args: [...pin.args], agentId: pin.agentId, version: pin.version, source: pin.source,
    publisherManifest: pin.publisherManifest, ...(pin.compressedCommand ? { compressedCommand: pin.compressedCommand } : {}),
    checksum: { algorithm: digest.algorithm, hex: digest.hex.toLowerCase() },
    executableSha256: createHash("sha256").update(await readFile(command)).digest("hex"), integrity: "verified_publisher_checksum" as const }
  await createExclusiveFile(path.join(root, "installation.json"), JSON.stringify({ schemaVersion: 1, ...installation }) + "\n", { mode: 0o600 })
  return installation
}
