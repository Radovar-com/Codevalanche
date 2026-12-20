import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"

const [root, serviceModulePath] = process.argv.slice(2)
if (!root || !serviceModulePath) throw new Error("root_and_service_module_required")
const { createCodevalancheDesktopUpdateService } = await import(pathToFileURL(serviceModulePath).href)
// Read from the desktop contract above the service rather than restated here: the
// terminal status is one fact with two accepted spellings (W3-F1), and a
// harness with its own copy of the answer is how the two drift.
const { isCodevalancheDesktopUpdateReadyToInstall } = await import(pathToFileURL(
  path.join(path.dirname(serviceModulePath), "..", "codevalancheDesktopUpdateUiContract.ts"),
).href)

const version = "9.9.9"
const fileName = "Codevalanche-Setup-9.9.9.exe"
const bytes = Buffer.from("MZ service-to-rust canonical installer fixture\n", "utf8")
const sha512 = createHash("sha512").update(bytes).digest("base64")
const candidate = {
  version,
  channel: "stable",
  commit: "0123456789abcdef0123456789abcdef01234567",
  artifactUrl: `https://releases.example.test/${fileName}`,
  fileName,
  expectedTotalBytes: bytes.length,
  sha512,
  fromVersion: "0.2.0",
  rolloutStage: "general",
  signerPins: { subjectSha256: "a".repeat(64), thumbprintSha256: "b".repeat(64) },
}
const service = createCodevalancheDesktopUpdateService({
  stagingRoot: path.join(root, "updates"),
  currentVersion: "0.2.0",
  checkForUpdate: async () => candidate,
  dependencies: {
    log: {
      warn: (fields, message) => console.error(message, fields),
      error: (fields, message) => console.error(message, fields),
    },
    runRustDownload: async (request) => {
      await mkdir(path.dirname(request.destinationPath), { recursive: true })
      await writeFile(request.destinationPath, bytes)
      return { kind: "published", path: request.destinationPath, sha256: "c".repeat(64), bytes: bytes.length, resumed: false }
    },
    withRelay: async (_remote, run) => run("http://127.0.0.1:1/artifact"),
    inspectRustStaging: async () => ({ kind: "inspected", state: "absent", bytes: 0 }),
    sweepRustStaging: async () => ({ kind: "swept", removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
    now: () => new Date("2026-09-01T11:00:00.000Z"),
  },
})
if (!(await service.check()).ok) throw new Error("check_failed")
if (!(await service.download()).ok) throw new Error("download_start_failed")
await service.settle()
// W3-F1: the terminal staging status is the one the durable audit record has
// always used. `downloaded` is still accepted here so this harness reads the
// same on an older service.
if (!isCodevalancheDesktopUpdateReadyToInstall(service.getState().status)) {
  throw new Error(`download_failed:${service.getState().failureCode}`)
}
process.stdout.write(`${JSON.stringify({ version, fileName, bytes: bytes.length, sha512 })}\n`)
