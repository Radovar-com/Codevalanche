import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"

const [root, servicePath, installerFixture, refusal = "update_halted_by_publisher"] = process.argv.slice(2)
const { createCodevalancheDesktopUpdateService } = await import(pathToFileURL(servicePath).href)
const { CodevalancheDesktopUpdateFeedError } = await import(pathToFileURL(
  path.join(path.dirname(servicePath), "codevalancheDesktopUpdateFeedSource.ts"),
).href)
const bytes = await readFile(installerFixture)
const candidate = {
  version: "0.2.0", channel: "stable", commit: "0123456789abcdef0123456789abcdef01234567",
  artifactUrl: "https://releases.example.test/Codevalanche-Setup.exe", fileName: "Codevalanche-Setup.exe",
  expectedTotalBytes: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64"),
  signerPins: { subjectSha256: "a".repeat(64), thumbprintSha256: "b".repeat(64) },
}
let halted = false
const service = createCodevalancheDesktopUpdateService({
  stagingRoot: path.join(root, "updates"), currentVersion: "0.1.39",
  checkForUpdate: async () => {
    if (halted) throw new CodevalancheDesktopUpdateFeedError(refusal)
    return candidate
  },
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
    withRelay: async (_url, run) => run("http://127.0.0.1:1/artifact"),
    inspectRustStaging: async () => ({ kind: "inspected", state: "absent", bytes: 0 }),
    sweepRustStaging: async () => ({ kind: "swept", removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
  },
})
assert.equal((await service.check()).ok, true)
assert.equal((await service.download()).ok, true)
await service.settle()
assert.equal(service.getState().status, "ready_to_install")
const commands = createInterface({ input: process.stdin })
process.stdout.write('ready\n')
for await (const command of commands) {
  assert.equal(command, "halt")
  halted = true
  const answer = await service.check()
  assert.equal(answer.error, refusal)
  if (refusal === "update_halted_by_publisher") {
    await service.recover()
    assert.deepEqual(await service.download(), { ok: false, error: "no_update_candidate" })
  }
  process.stdout.write(`${JSON.stringify({ answer, state: service.getState() })}\n`)
  // An already prepared native intent now runs while this process is gone.
  break
}
