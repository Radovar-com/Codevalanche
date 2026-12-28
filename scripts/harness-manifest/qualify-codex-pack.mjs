import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { listCodevalancheRuntimePackSources } from "../../lib/ai/runtimePackRegistry.ts"
import { readCodevalancheRuntimePackDescriptor } from "../../lib/ai/runtimePackDescriptor.ts"
import { resolveCodevalancheHarnessCodexPackSource } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import { canaryCodevalancheDesktopCodexRuntime } from "../../tools/codex-pack/codevalancheDesktopCodexRuntimeCanary.ts"
import { terminateCodevalancheDesktopCodexCliAppServerTree } from "../../tools/codex-pack/codevalancheDesktopCodexCliProcessTree.ts"
import { resolveRuntimePackArchiveExtractor } from "../../lib/ai/runtimePackActivation.ts"
import { retryCodevalancheWhileBusy } from "../../tools/codex-pack/codevalancheDesktopBusyRetry.ts"
import { inventoryCodexPayload, assertCodexPayloadClosure } from "../prepare-codevalanche-codex-cli-package.mjs"
import { createProbeProfile, profileEnvironment, assertEnvironmentIsolated } from "../probes/lib/probe-profile.mjs"
import { describeGigabytes, resolveHarnessProbeMinimumFreeBytes } from "../probes/harness-update/common.mjs"

const repo = fileURLToPath(new URL("../..", import.meta.url))
const scratch = path.resolve("C:/cvw/harness-update-scratch")
const compiled = listCodevalancheRuntimePackSources().find(row => row.packId === "codex-cli-win32-x64")
const floorBytes = fs.readFileSync(path.join(repo, "desktop", "runtime-packs", compiled.descriptorFile), "utf8")
const floor = JSON.parse(floorBytes)
const maximumArchiveBytes = 400_000_000
const exactVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u
const fail = code => { throw new Error(`codex_qualification_${code}`) }
const inside = (root, target) => { const rel = path.relative(path.resolve(root), path.resolve(target)); return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel) }
const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex")

/** Test dependency injection never enters the CLI, environment, registry or key URL. */
export function verifyCodexPackRegistryMetadata(version, metadata, authority = compiled) {
  if (!exactVersion.test(version) || authority.publisher.kind !== "authenticode+npm") fail("version_invalid")
  const platformVersion = `${version}-win32-x64`
  const url = `https://registry.npmjs.org/@openai/codex/-/codex-${platformVersion}.tgz`
  if (metadata?.name !== authority.publisher.package || metadata.version !== platformVersion || metadata.dist?.tarball !== url) fail("metadata_identity_invalid")
  const integrity = metadata.dist.integrity
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) fail("integrity_invalid")
  const digest = integrity.slice(7)
  if (Buffer.from(digest, "base64").length !== 64 || Buffer.from(digest, "base64").toString("base64") !== digest) fail("integrity_invalid")
  const signature = metadata.dist.signatures?.find(row => row.keyid === authority.publisher.npmKeyId)
  if (!signature || typeof signature.sig !== "string") fail("npm_key_invalid")
  const key = crypto.createPublicKey({ key: Buffer.from(authority.publisher.npmPublicKeySpki, "base64"), type: "spki", format: "der" })
  if (!crypto.verify("sha256", Buffer.from(`${authority.publisher.package}@${platformVersion}:${integrity}`), key, Buffer.from(signature.sig, "base64"))) fail("npm_signature_invalid")
  return { url, platformVersion, sha512: digest, npmSignature: signature.sig }
}

export function buildCodexPackDescriptor(version, payload, packRevision = version === floor.engineVersion ? floor.packRevision : floor.packRevision + 1) {
  if (!exactVersion.test(version) || !Number.isSafeInteger(packRevision) || packRevision < floor.packRevision
    || version !== floor.engineVersion && packRevision <= floor.packRevision
    || version === floor.engineVersion && packRevision !== floor.packRevision) fail("revision_invalid")
  const descriptor = { format: floor.format, packId: floor.packId, engine: floor.engine, engineVersion: version, packRevision,
    os: floor.os, arch: floor.arch, accelerators: floor.accelerators, artifactFormats: floor.artifactFormats, operations: floor.operations,
    protocolVersions: floor.protocolVersions, entrypoint: floor.entrypoint, payload }
  if (!readCodevalancheRuntimePackDescriptor(descriptor)) fail("descriptor_invalid")
  const bytes = `${JSON.stringify(descriptor, null, 2)}\n`
  if (version === floor.engineVersion && sha256(bytes) !== compiled.descriptorSha256) fail("bundled_descriptor_drift")
  return bytes
}

async function readMetadata(version, fetchImpl) {
  const url = `https://registry.npmjs.org/@openai/codex/${version}-win32-x64`
  const response = await fetchImpl(url, { method: "GET", redirect: "error", credentials: "omit", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) })
  if (!response.ok || !response.body) fail("metadata_unavailable")
  const reader = response.body.getReader(), chunks = []; let size = 0
  try {
    while (true) { const chunk = await reader.read(); if (chunk.done) break; size += chunk.value.length; if (size > 1_000_000) { await reader.cancel(); fail("metadata_too_large") } chunks.push(chunk.value) }
  } finally { reader.releaseLock() }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))) } catch { fail("metadata_invalid") }
}

async function hashArchive(file) {
  const before = fs.lstatSync(file, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximumArchiveBytes) || path.resolve(fs.realpathSync(file)) !== path.resolve(file)) fail("archive_shape_invalid")
  const sha = crypto.createHash("sha256"), sri = crypto.createHash("sha512")
  for await (const chunk of fs.createReadStream(file)) { sha.update(chunk); sri.update(chunk) }
  const after = fs.lstatSync(file, { bigint: true })
  if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => before[key] !== after[key])) fail("archive_changed")
  return { sizeBytes: Number(before.size), sha256: sha.digest("hex"), sha512: sri.digest("base64") }
}

async function downloadArchive(url, destination, expectedSri, fetchImpl) {
  const response = await fetchImpl(url, { method: "GET", redirect: "error", credentials: "omit", headers: { Accept: "application/octet-stream", "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(120_000) })
  if (!response.ok || !response.body || Number(response.headers.get("content-length") ?? 0) > maximumArchiveBytes) fail("archive_download_failed")
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`, handle = await fsp.open(temporary, "wx")
  const reader = response.body.getReader(), hash = crypto.createHash("sha512"); let size = 0
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break
      size += part.value.length; if (size > maximumArchiveBytes) { await reader.cancel(); fail("archive_too_large") }
      hash.update(part.value)
      let offset = 0
      while (offset < part.value.length) { const written = await handle.write(part.value, offset, part.value.length - offset); if (written.bytesWritten <= 0) fail("archive_write_failed"); offset += written.bytesWritten }
    }
    if (hash.digest("base64") !== expectedSri) fail("archive_integrity_invalid")
    await handle.close(); await fsp.rename(temporary, destination)
  } finally { reader.releaseLock(); await handle.close().catch(() => {}); if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
}

function hostFreeBytes() {
  const stat = fs.statfsSync(process.platform === "win32" ? "C:/" : scratch, { bigint: true })
  return Number(stat.bavail * stat.bsize)
}

/** The floor is the probes' own (common.mjs: 40 GB, or what one qualification needs on a GitHub-hosted runner); only the free-space number and, for that choice, the environment are injectable (tests). */
function assertDisk(readFreeBytes = hostFreeBytes, env = process.env) {
  const bytes = readFreeBytes()
  if (bytes < resolveHarnessProbeMinimumFreeBytes(env)) fail(`disk_below_floor:${describeGigabytes(bytes)}`)
  return bytes
}

/** Each pass decompresses the whole archive: minutes, not seconds, on a cold runner disk. */
const ARCHIVE_COMMAND_TIMEOUT_MS = 300_000
/** Windows PowerShell's first start in an empty probe profile; the reader inside gets this budget. */
const PUBLISHER_IDENTITY_TIMEOUT_MS = 120_000

/**
 * Each command names itself in its refusal and gets a budget sized to its work. A flat 30 s
 * refused Codex 0.162.1 on a GitHub-hosted runner (robot run 38074431287, 10 Oct 2026) with a
 * bare "process_timeout" that did not say whether unpacking or the signature read was slow.
 */
async function runCommand(executable, args, env, cwd, { label, maximum = 4_000_000, timeoutMs }) {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env, cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
    let output = "", settled = false, terminating = false
    const finish = error => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(output) }
    const terminate = () => { if (terminating || settled) return; terminating = true; void (child.pid ? terminateCodevalancheDesktopCodexCliAppServerTree({ pid: child.pid, env, platform: process.platform }) : Promise.resolve(false)).then(() => { child.kill("SIGKILL"); finish(new Error(`codex_qualification_process_timeout:${label}`)) }) }
    const timer = setTimeout(terminate, timeoutMs)
    child.stdout.on("data", bytes => { output += String(bytes); if (Buffer.byteLength(output) > maximum) terminate() })
    child.stderr.resume()
    child.once("error", () => finish(new Error(`codex_qualification_process_failed:${label}`)))
    child.once("close", code => finish(code === 0 ? null : new Error(`codex_qualification_process_failed:${label}`)))
  })
}

async function extractArchive(archive, root, payloadPrefix, env) {
  const tar = resolveRuntimePackArchiveExtractor(env)
  const names = await runCommand(tar, ["-tf", archive], env, root, { label: "archive-list", timeoutMs: ARCHIVE_COMMAND_TIMEOUT_MS })
  for (const name of names.split(/\r?\n/u).filter(Boolean)) {
    const parts = name.replace(/\/$/u, "").split("/")
    if (parts[0] !== "package" || parts.some(part => !part || part === "." || part === "..") || name.includes("\\") || name.includes(":") || name.includes("\0")) fail("archive_entries_invalid")
  }
  const verbose = await runCommand(tar, ["-tvf", archive], env, root, { label: "archive-links", timeoutMs: ARCHIVE_COMMAND_TIMEOUT_MS })
  if (verbose.split(/\r?\n/u).some(line => line && !["-", "d"].includes(line[0]))) fail("archive_links_refused")
  await runCommand(tar, ["-xf", archive, "-C", root, payloadPrefix], env, root, { label: "archive-extract", timeoutMs: ARCHIVE_COMMAND_TIMEOUT_MS })
}

/** Windows keeps the folder Codex just used busy for a moment; each step is retried (codevalancheDesktopBusyRetry.ts). */
async function removeOwnedTree(target, ownerRoot, busyRetry) {
  if (!inside(ownerRoot, target) || path.resolve(target) === path.resolve(ownerRoot)) fail("cleanup_escape")
  const entries = []
  const inspect = file => { const stat = fs.lstatSync(file); if (stat.isSymbolicLink() || path.resolve(fs.realpathSync(file)) !== path.resolve(file)) fail("cleanup_reparse"); if (stat.isDirectory()) for (const name of fs.readdirSync(file)) inspect(path.join(file, name)); entries.push({ file, directory: stat.isDirectory() }) }
  if (!fs.existsSync(target)) return
  inspect(target)
  for (const entry of entries) { if (fs.lstatSync(entry.file).isSymbolicLink()) fail("cleanup_reparse"); await retryCodevalancheWhileBusy(() => entry.directory ? fs.rmdirSync(entry.file) : fs.unlinkSync(entry.file), busyRetry) }
}

/** Mechanical provider/protocol qualification only. Live Lot D remains explicit. */
export async function qualifyCodexPack(version, options = {}, deps = {}) {
  if (!exactVersion.test(version)) fail("version_invalid")
  const authority = deps.authority ?? compiled
  const out = path.resolve(options.out ?? path.join(scratch, "codex-qualified", `${version}-${crypto.randomUUID()}`))
  if (!inside(scratch, out) || out === scratch || fs.existsSync(out)) fail("output_invalid")
  fs.mkdirSync(path.dirname(out), { recursive: true })
  if (path.resolve(fs.realpathSync(path.dirname(out))) !== path.dirname(out)) fail("output_reparse")
  const profile = createProbeProfile({ runRoot: path.join(scratch, "codex-qualification-work"), name: `${version}-${crypto.randomUUID()}` })
  const env = { ...profileEnvironment(profile), SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", PATH: "C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0", LANG: "C", LC_ALL: "C" }
  assertEnvironmentIsolated(profile, env)
  const fetchImpl = deps.fetchImpl ?? fetch
  const checkDisk = () => assertDisk(deps.freeBytes, deps.env)
  try {
    // Inside the try: a refusal at the floor must still dispose of the probe profile created above.
    const disk = [{ phase: "start", freeBytes: checkDisk() }]
    const metadata = await readMetadata(version, fetchImpl), pin = verifyCodexPackRegistryMetadata(version, metadata, authority)
    const defaultCache = path.join(scratch, "codex-archive-cache", `codex-${pin.platformVersion}.tgz`)
    if (options.cacheFile && !path.isAbsolute(options.cacheFile)) fail("cache_path_invalid")
    const archive = path.resolve(options.cacheFile ?? defaultCache)
    if (!archive.endsWith(".tgz")) fail("cache_path_invalid")
    let downloaded = false
    if (!fs.existsSync(archive)) {
      if (options.cacheFile) fail("cache_missing")
      fs.mkdirSync(path.dirname(defaultCache), { recursive: true }); if (path.resolve(fs.realpathSync(path.dirname(defaultCache))) !== path.dirname(defaultCache)) fail("cache_reparse")
      disk.push({ phase: "download", freeBytes: checkDisk() })
      await (deps.downloadArchive ?? downloadArchive)(pin.url, archive, pin.sha512, fetchImpl); downloaded = true
    }
    const archiveDigest = await hashArchive(archive)
    if (archiveDigest.sha512 !== pin.sha512) fail("archive_integrity_invalid")
    const extraction = path.join(profile.root, "extract")
    fs.mkdirSync(extraction)
    disk.push({ phase: "extract", freeBytes: checkDisk() })
    await (deps.extractArchive ?? extractArchive)(archive, extraction, authority.archive.payloadRoot, env)
    if (JSON.stringify(await hashArchive(archive)) !== JSON.stringify(archiveDigest)) fail("archive_changed")
    const payloadRoot = path.resolve(extraction, authority.archive.payloadRoot)
    if (!inside(extraction, payloadRoot) || path.resolve(fs.realpathSync(payloadRoot)) !== payloadRoot) fail("payload_escape")
    const payload = inventoryCodexPayload(payloadRoot); assertCodexPayloadClosure(payload)
    const descriptor = buildCodexPackDescriptor(version, payload, options.packRevision)
    const parsed = JSON.parse(descriptor), entry = payload.find(row => row.file === parsed.entrypoint)
    if (!entry) fail("entrypoint_missing")
    const executable = path.join(payloadRoot, parsed.entrypoint)
    const identity = deps.readPublisherIdentity ? await deps.readPublisherIdentity(executable) : JSON.parse(await runCommand(process.execPath,
      ["-e", "console.log(JSON.stringify(require(process.argv[1]).readCodevalancheProcessSupervisorAuthenticodeIdentity(process.argv[2], Number(process.argv[3]))))", path.join(repo, "lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs"), executable, String(PUBLISHER_IDENTITY_TIMEOUT_MS)],
      env, profile.root, { label: "publisher-identity", maximum: 4096, timeoutMs: PUBLISHER_IDENTITY_TIMEOUT_MS + 15_000 }))
    if (identity?.status !== "valid" || identity.subjectSha256 !== authority.publisher.subjectSha256 || !/^[a-f0-9]{64}$/u.test(identity.thumbprintSha256 ?? "")) fail("publisher_invalid")
    const codexPack = { cliVersion: version, descriptor, descriptorSha256: sha256(descriptor), executableSha256: entry.sha256,
      archive: archiveDigest, publisher: { version: pin.platformVersion, npmSignature: pin.npmSignature, thumbprintSha256: identity.thumbprintSha256 } }
    if (!resolveCodevalancheHarnessCodexPackSource(codexPack)) fail("source_invalid")
    disk.push({ phase: "canary", freeBytes: checkDisk() })
    const healthy = deps.runCanary ? await deps.runCanary({ descriptor: parsed, payloadRoot, stateRoot: profile.userData, env }) : await canaryCodevalancheDesktopCodexRuntime({ descriptor: parsed, payloadRoot, stateRoot: profile.userData,
      deps: { spawnImpl: (exe, args, opts) => { disk.push({ phase: "app-server-spawn", freeBytes: checkDisk() }); return spawn(exe, [...args], opts) } } })
    if (!healthy) fail("canary_failed")
    const after = inventoryCodexPayload(payloadRoot)
    if (JSON.stringify(after) !== JSON.stringify(payload)) fail("payload_changed")
    const report = { schema: "codevalanche.codex-pack-qualification@1", version, packRevision: parsed.packRevision, archive, downloaded,
      npmSignatureVerified: true, authenticodeVerified: true, payloadMembersVerified: payload.length, protocolCanary: "passed",
      descriptorSha256: codexPack.descriptorSha256, executableSha256: entry.sha256, accountEntitlementObserved: false, lotDComplete: false, disk }
    fs.mkdirSync(out)
    fs.writeFileSync(path.join(out, "descriptor.json"), descriptor)
    fs.writeFileSync(path.join(out, "codexPack.json"), `${JSON.stringify(codexPack, null, 2)}\n`)
    fs.writeFileSync(path.join(out, "QUALIFICATION.json"), `${JSON.stringify(report, null, 2)}\n`)
    fs.writeFileSync(path.join(out, "LOT-D-CHECKLIST.md"), `# Codex ${version} — pending live Lot D\n\nArtifact integrity and empty-profile protocol passed. No API/subscription account access is asserted.\n\n- [ ] Same-version complete Windows artifact and schema\n- [ ] Initialize, model, permission, Start, Resume, Steer, Stop\n- [ ] Review modes and Fast → normal\n- [ ] Metadata and helpers from a detached parent\n- [ ] No model/account substitution\n- [ ] Measured speed comparison\n- [ ] Same-version regenerated local fallback metadata with provenance\n- [ ] Harness conformance suites\n`)
    return { out, codexPack, report }
  } finally { await removeOwnedTree(profile.root, path.dirname(profile.root), deps.busyRetry) }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const [version, ...args] = process.argv.slice(2), options = {}, keys = { "--out": "out", "--cache-file": "cacheFile", "--pack-revision": "packRevision" }
  for (let index = 0; index < args.length; index += 2) { const name = keys[args[index]]; if (!name || !args[index + 1] || Object.hasOwn(options, name)) fail("arguments_invalid"); options[name] = name === "packRevision" ? Number(args[index + 1]) : args[index + 1] }
  const result = await qualifyCodexPack(version, options)
  process.stdout.write(`${JSON.stringify({ out: result.out, version, descriptorSha256: result.codexPack.descriptorSha256, executableSha256: result.codexPack.executableSha256, lotDComplete: false })}\n`)
}
