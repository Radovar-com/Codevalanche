/** Explicit test-only asset download; immutable URLs, exact lengths and SHA256. */
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { CODEVALANCHE_NATURAL_VOICE_ASSETS } from "../../lib/codevalanche/voice/codevalancheNaturalVoiceCatalog.ts"

const root = process.env.CODEVALANCHE_NATURAL_VOICE_TEST_ASSETS
if (!root || !path.isAbsolute(root)) throw new Error("Set an absolute CODEVALANCHE_NATURAL_VOICE_TEST_ASSETS test directory")
for (const asset of CODEVALANCHE_NATURAL_VOICE_ASSETS) {
  const file = path.join(root, ...asset.relativePath.split("/"))
  const valid = async () => {
    try { return (await stat(file)).size === asset.bytes && createHash("sha256").update(await readFile(file)).digest("hex") === asset.sha256 } catch { return false }
  }
  if (!await valid()) {
    await mkdir(path.dirname(file), { recursive: true })
    const response = await fetch(asset.url, { signal: AbortSignal.timeout(600_000) })
    if (!response.ok) throw new Error(`Download failed ${asset.relativePath}: ${response.status}`)
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.length !== asset.bytes || createHash("sha256").update(data).digest("hex") !== asset.sha256) throw new Error(`Asset hash/length mismatch: ${asset.relativePath}`)
    await writeFile(`${file}.part`, data)
    await rename(`${file}.part`, file)
  }
  console.log(JSON.stringify({ path: asset.relativePath, bytes: asset.bytes, sha256: asset.sha256, verified: true }))
}
