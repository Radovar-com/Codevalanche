/**
 * The speaker model as the installer carries it, for fn4-voice-host.rs: the public WeSpeaker file, at a fixed
 * revision, rewritten to 16 bits by scripts/voice/make-natural-voice-bundle.py. Both the file that comes in and
 * the one that goes out are checked by SHA-256. Needs Python 3.12; its packages stay in this ignored folder.
 *
 *   node tests/voice/fn4-voice-speaker-model.mts
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { getEnvironment } from "../../lib/config/environment.ts"

const root = path.resolve("scratchpad/fn4-speaker-model")
const source = path.join(root, "voxceleb_CAM++.onnx")
const model = path.join(root, "campplus.onnx")
const packages = path.join(root, "python")
const catalog = JSON.parse(readFileSync("desktop/native/rust/codevalanche-conversations/src/voice/catalog.json", "utf8"))
const pinned = catalog.bundle.assets.find((asset: { relativePath: string }) => asset.relativePath === "speaker/campplus.onnx")
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const ready = (file: string, sha256: string) => existsSync(file) && digest(readFileSync(file)) === sha256

mkdirSync(root, { recursive: true })
if (!ready(model, pinned.sha256)) {
  const sourceSha256 = "b50810498b5bcf5773d086f6993d344476bd0c88b566a41e8d801aaf8461efad"
  if (!ready(source, sourceSha256)) {
    const response = await fetch(
      "https://huggingface.co/Wespeaker/wespeaker-voxceleb-campplus/resolve/acf623ad8ca746e50baa432255cf8fc57c669c45/voxceleb_CAM%2B%2B.onnx",
      { signal: AbortSignal.timeout(600_000) },
    )
    if (!response.ok) throw new Error(`speaker model download failed: ${response.status}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (digest(bytes) !== sourceSha256) throw new Error("the downloaded speaker model is not the pinned one")
    writeFileSync(source, bytes)
  }
  // A hosted machine keeps several versions, and its default one moves.
  const environment = getEnvironment()
  const tools = environment.RUNNER_TOOL_CACHE
  const hosted = tools
    ? globSync("Python/3.12.*/x64/python.exe", { cwd: tools }).map(file => path.join(tools, file)).at(-1)
    : undefined
  const python = (args: string[]) => execFileSync(hosted ?? "python", args, { env: { ...environment, PYTHONPATH: packages }, stdio: ["ignore", "inherit", "inherit"] })
  // The versions make-natural-voice-bundle.py names: with others the bytes that come out differ.
  python(["-m", "pip", "install", "--quiet", "--only-binary", ":all:", "--upgrade", "--target", packages,
    "onnx==1.23.2", "onnxconverter-common==1.16.0", "onnxruntime==1.31.1", "numpy==2.5.4"])
  python(["scripts/voice/make-natural-voice-bundle.py", "--speaker-only", source, model])
  if (!ready(model, pinned.sha256)) throw new Error("the rewritten speaker model is not the one the installer carries")
}
console.log(JSON.stringify({ model, sha256: pinned.sha256, verified: true }))
