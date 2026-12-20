import fs from "node:fs/promises"
import path from "node:path"
import { createReadStream } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { pipeline } from "node:stream/promises"
import { appendFileDurable, moveEntry, openScratchFile, writeScratchFile } from "../../desktop/bridge/durable-file-io.mjs"
import { open as openZip, type Entry, type ZipFile } from "yauzl"
import {
  createCodevalancheOutboundFetch,
  type CodevalancheOutboundFetchInit,
} from "../runtime/codevalancheOutboundHttpClient.ts"
import { AndroidDeviceError } from "./codevalancheAndroidContracts.ts"
import {
  androidFreeBytes,
  assertAndroidSpace,
  ANDROID_AVD_STORAGE_BYTES,
  ANDROID_FREE_DISK_FLOOR_BYTES,
} from "./codevalancheAndroidSdk.ts"
import { androidJavaStatus, detectAndroidJava, type AndroidJavaStatus } from "./codevalancheAndroidJava.ts"
import { androidLocalPackageXml } from "./codevalancheAndroidPackageMetadata.ts"
import { ensureCodevalancheDesktopPrivateDirectory } from "../desktop/codevalancheDesktopPrivateDirectory.ts"

type Fetch = (url: string, init?: CodevalancheOutboundFetchInit) => Promise<Response>
export type AndroidPackage = {
  id: string
  name: string
  url: string
  bytes: number
  algorithm: "sha1" | "sha256"
  sha: string
  licence: string
  licenceId: string
  packageXml: string
}
export type AndroidInstallPlan = {
  id: string
  root: string
  packages: AndroidPackage[]
  downloadBytes: number
  requiredBytes: number
  availableBytes?: number
  java?: AndroidJavaStatus
  licences: { hash: string; text: string; id: string }[]
}
export type AndroidInstallAcceptance = { planId: string; accepted: boolean; licences: string[] }
const googleFetch = createCodevalancheOutboundFetch("artifact_download")
const decodeXml = (text: string) =>
  text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, n: string) =>
      String.fromCodePoint(n[0] === "x" ? parseInt(n.slice(1), 16) : Number(n)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
const tag = (xml: string, name: string) =>
  xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? ""
function officialUrl(url: string): void {
  const target = new URL(url)
  if (
    target.origin !== "https://dl.google.com" ||
    !target.pathname.startsWith("/android/repository/") ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  )
    throw new AndroidDeviceError("catalogue")
}
export function parseAndroidCatalogue(xml: string, base: string, host: string, abi: string): AndroidPackage[] {
  officialUrl(base)
  if (xml.length > 16 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new AndroidDeviceError("catalogue")
  const licences = new Map(
    [...xml.matchAll(/<license\b[^>]*id="([\w.-]+)"[^>]*>([\s\S]*?)<\/license>/g)].map((match) => [
      match[1],
      decodeXml(match[2]),
    ]),
  )
  const packages: AndroidPackage[] = []
  for (const match of xml.matchAll(/<remotePackage\b([^>]*)>([\s\S]*?)<\/remotePackage>/g)) {
    const id = match[1].match(/\bpath="([\w;.-]+)"/)?.[1],
      body = match[2]
    if (!id || /obsolete="true"/.test(match[1]) || /<channelRef ref="channel-[1-9]"/.test(body)) continue
    if (
      !["cmdline-tools;latest", "platform-tools", "emulator"].includes(id) &&
      !new RegExp(`^system-images;android-\\d+(\\.\\d+)?;google_apis;${abi}$`).test(id)
    )
      continue
    const licenceId = body.match(/<uses-license\b[^>]*ref="([\w.-]+)"/)?.[1] ?? "",
      licence = licences.get(licenceId)
    if (!licence) throw new AndroidDeviceError("licence")
    for (const archive of body.matchAll(/<archive>([\s\S]*?)<\/archive>/g)) {
      const archiveHost = tag(archive[1], "host-os"),
        arch = tag(archive[1], "host-arch")
      if (
        (archiveHost && archiveHost !== host) ||
        (arch && !(abi === "arm64-v8a" ? ["aarch64", "arm64"] : ["x86_64", "x64"]).includes(arch))
      )
        continue
      const complete = tag(archive[1], "complete"),
        bytes = Number(tag(complete, "size")),
        checksum = complete.match(/<checksum(?:\s+type="(sha1|sha256)")?>([\da-f]+)<\/checksum>/i)
      if (!checksum || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 16 * 1024 ** 3)
        throw new AndroidDeviceError("catalogue")
      const algorithm = (checksum[1] ?? "sha1") as "sha1" | "sha256",
        sha = checksum[2].toLowerCase(),
        url = new URL(decodeXml(tag(complete, "url")), base).href
      officialUrl(url)
      if (sha.length !== (algorithm === "sha256" ? 64 : 40)) throw new AndroidDeviceError("catalogue")
      const name = decodeXml(tag(body, "display-name"))
      const packageXml = androidLocalPackageXml({ repository: xml, body, id, name, licence, licenceId })
      packages.push({ id, name, bytes, url, algorithm, sha, licence, licenceId, packageXml })
      break
    }
  }
  return packages
}
export function createAndroidInstallPlan(packages: AndroidPackage[], root: string): AndroidInstallPlan {
  const selected = ["cmdline-tools;latest", "platform-tools", "emulator"].map((id) =>
    packages.find((item) => item.id === id),
  )
  selected.push(
    packages
      .filter((item) => item.id.startsWith("system-images;"))
      .sort((a, b) => Number(b.id.split(";")[1].slice(8)) - Number(a.id.split(";")[1].slice(8)))[0],
  )
  if (selected.some((item) => !item) || !path.isAbsolute(root)) throw new AndroidDeviceError("catalogue")
  const items = selected as AndroidPackage[],
    downloadBytes = items.reduce((sum, item) => sum + item.bytes, 0)
  const licences = [
    ...new Map(
      items.map((item) => {
        const hash = createHash("sha256").update(item.licence).digest("hex")
        return [hash, { hash, text: item.licence, id: item.licenceId }]
      }),
    ).values(),
  ]
  // Expanded SDK budget is bounded by extraction quotas. The larger of the
  // writable AVD or largest in-flight archive is needed, never both at once.
  const temporaryOrDevice = Math.max(ANDROID_AVD_STORAGE_BYTES, ...items.map((item) => item.bytes))
  return {
    id: randomUUID(),
    root,
    packages: items,
    licences,
    downloadBytes,
    requiredBytes: downloadBytes * 4 + temporaryOrDevice + ANDROID_FREE_DISK_FLOOR_BYTES,
  }
}
export async function fetchAndroidInstallPlan(root: string, signal?: AbortSignal): Promise<AndroidInstallPlan> {
  const java = androidJavaStatus(await detectAndroidJava({ signal }))
  const abi = process.arch === "arm64" ? "arm64-v8a" : "x86_64",
    host = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macosx" : "linux"
  const packages: AndroidPackage[] = []
  for (const source of [
    "https://dl.google.com/android/repository/repository2-3.xml",
    "https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml",
  ]) {
    const response = await googleFetch(source, { signal, redirect: "error" })
    if (!response.ok) {
      await response.body?.cancel()
      throw new AndroidDeviceError("catalogue")
    }
    const reader = response.body?.getReader()
    if (!reader) throw new AndroidDeviceError("catalogue")
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        size += next.value.length
        if (size > 16 * 1024 ** 2) throw new AndroidDeviceError("catalogue")
        chunks.push(next.value)
      }
    } finally {
      await reader.cancel()
    }
    packages.push(
      ...parseAndroidCatalogue(
        Buffer.concat(chunks).toString("utf8"),
        source.slice(0, source.lastIndexOf("/") + 1),
        host,
        abi,
      ),
    )
  }
  return { ...createAndroidInstallPlan(packages, root), availableBytes: await androidFreeBytes(root), java }
}
export async function downloadAndroidArchive(
  item: AndroidPackage,
  file: string,
  fetcher: Fetch = googleFetch,
  signal?: AbortSignal,
  progress?: (bytes: number) => void,
): Promise<void> {
  officialUrl(item.url)
  let offset = await fs.stat(file).then(
    (stat) => stat.size,
    () => 0,
  )
  if (offset > item.bytes) {
    // A staged download longer than the item cannot be resumed: start it over.
    await (await openScratchFile(file, "w")).close()
    offset = 0
  }
  if (offset < item.bytes) {
    const response = await fetcher(item.url, {
      signal,
      redirect: "error",
      headers: offset ? { Range: `bytes=${offset}-` } : {},
    })
    if (response.status === 200) offset = 0
    else if (
      response.status !== 206 ||
      response.headers.get("content-range") !== `bytes ${offset}-${item.bytes - 1}/${item.bytes}`
    ) {
      await response.body?.cancel()
      throw new AndroidDeviceError("download")
    }
    const reader = response.body?.getReader()
    if (!reader) throw new AndroidDeviceError("download")
    const handle = await openScratchFile(file, offset ? "a" : "w", 0o600)
    try {
      for (;;) {
        signal?.throwIfAborted()
        const next = await reader.read()
        if (next.done) break
        offset += next.value.length
        if (offset > item.bytes) throw new AndroidDeviceError("checksum")
        await handle.write(next.value)
        progress?.(offset)
      }
    } finally {
      await handle.close()
      await reader.cancel()
    }
  }
  if (offset !== item.bytes) throw new AndroidDeviceError("download")
  const hash = createHash(item.algorithm)
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest("hex") !== item.sha) {
    await fs.unlink(file)
    throw new AndroidDeviceError("checksum")
  }
}
export async function extractAndroidArchive(
  file: string,
  destination: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  const zip = await new Promise<ZipFile>((resolve, reject) =>
    openZip(file, { lazyEntries: true, validateEntrySizes: true }, (error, archive) =>
      error || !archive ? reject(new AndroidDeviceError("archive")) : resolve(archive),
    ),
  )
  let count = 0,
    size = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const entry = await new Promise<Entry | null>((resolve, reject) => {
        const done = (entry: Entry | null, error?: Error) => {
          zip.removeListener("entry", next)
          zip.removeListener("end", end)
          zip.removeListener("error", fail)
          error ? reject(error) : resolve(entry)
        }
        const next = (entry: Entry) => done(entry),
          end = () => done(null),
          fail = (error: Error) => done(null, error)
        zip.once("entry", next)
        zip.once("end", end)
        zip.once("error", fail)
        zip.readEntry()
      })
      if (!entry) break
      const mode = (entry.externalFileAttributes >>> 16) & 0xffff,
        name = entry.fileName
      if (
        ++count > 200_000 ||
        !name ||
        name.includes("\\") ||
        name.includes("\0") ||
        name.split("/").some((part) => part === ".." || part.includes(":")) ||
        path.isAbsolute(name) ||
        (mode & 0xf000) === 0xa000 ||
        (size += entry.uncompressedSize) > maxBytes
      )
        throw new AndroidDeviceError("archive")
      const target = path.resolve(destination, name)
      if (!target.startsWith(path.resolve(destination) + path.sep)) throw new AndroidDeviceError("archive")
      if (name.endsWith("/")) {
        await fs.mkdir(target, { recursive: true, mode: 0o700 })
        continue
      }
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
        zip.openReadStream(entry, (error, value) =>
          error || !value ? reject(new AndroidDeviceError("archive")) : resolve(value),
        ),
      )
      const handle = await openScratchFile(target, "wx", mode & 0o111 ? 0o700 : 0o600)
      try {
        await pipeline(stream, handle.createWriteStream(), { signal })
      } finally {
        await handle.close().catch(() => undefined)
      }
    }
  } finally {
    zip.close()
  }
}
export async function installAndroidPackages(
  plan: AndroidInstallPlan,
  acceptance: AndroidInstallAcceptance,
  deps: {
    fetch?: Fetch
    freeBytes?: (root: string) => Promise<number>
    java?: typeof detectAndroidJava
    progress?: (step: string, bytes: number, total: number) => void
  } = {},
  signal?: AbortSignal,
): Promise<void> {
  if (!acceptance.accepted || acceptance.planId !== plan.id) throw new AndroidDeviceError("consent")
  if (plan.licences.some((licence) => !acceptance.licences.includes(licence.hash)))
    throw new AndroidDeviceError("licence")
  signal?.throwIfAborted()
  if (!(await (deps.java ?? detectAndroidJava)({ signal }))) throw new AndroidDeviceError("java")
  assertAndroidSpace(await (deps.freeBytes ?? androidFreeBytes)(plan.root), plan.requiredBytes)
  await ensureCodevalancheDesktopPrivateDirectory(plan.root)
  const staging = path.join(plan.root, ".downloads")
  await fs.mkdir(staging, { recursive: true, mode: 0o700 })
  let completed = 0
  for (const item of plan.packages) {
    signal?.throwIfAborted()
    const destination = path.join(plan.root, ...item.id.split(";"))
    if (
      await fs.stat(destination).then(
        () => true,
        () => false,
      )
    ) {
      completed += item.bytes
      continue
    }
    assertAndroidSpace(
      await (deps.freeBytes ?? androidFreeBytes)(plan.root),
      item.bytes * 5 + ANDROID_FREE_DISK_FLOOR_BYTES,
    )
    const archive = path.join(staging, `${item.sha}.part`)
    await downloadAndroidArchive(item, archive, deps.fetch, signal, (bytes) =>
      deps.progress?.("download", completed + bytes, plan.downloadBytes),
    )
    deps.progress?.("verify", completed + item.bytes, plan.downloadBytes)
    const unpack = await fs.mkdtemp(path.join(staging, "unpack-"))
    try {
      deps.progress?.("extract", completed + item.bytes, plan.downloadBytes)
      await extractAndroidArchive(archive, unpack, item.bytes * 4, signal)
      const roots = await fs.readdir(unpack)
      if (roots.length !== 1 || !(await fs.stat(path.join(unpack, roots[0])).then((stat) => stat.isDirectory())))
        throw new AndroidDeviceError("archive")
      await writeScratchFile(path.join(unpack, roots[0], "package.xml"), item.packageXml, { mode: 0o600 })
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
      await moveEntry(path.join(unpack, roots[0]), destination)
      await fs.unlink(archive)
    } finally {
      await fs.rm(unpack, { recursive: true, force: true })
    }
    completed += item.bytes
  }
  const licenceDir = path.join(plan.root, "licenses")
  await fs.mkdir(licenceDir, { recursive: true, mode: 0o700 })
  for (const licence of plan.licences)
    await appendFileDurable(
      path.join(licenceDir, licence.id),
      createHash("sha1").update(licence.text).digest("hex") + "\n",
      { mode: 0o600 },
    )
}
