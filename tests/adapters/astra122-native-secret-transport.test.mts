import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createCodevalancheNativeSecretBatch } from "../../lib/desktop/platform/codevalancheNativeSecretProtector.ts"

async function fixture(body: string, run: (root: string, exe: string, manifest: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "astra122-secret-transport-"))
  const directory = path.join(root, "runtime", "account-credentials")
  const exe = path.join(directory, "codevalanche-account-credential-authority")
  const manifest = path.join(directory, "codevalanche-account-credential-authority-package.json")
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(exe, `#!${process.execPath}\n${body}\n`)
    await chmod(exe, 0o700)
    const bytes = await readFile(exe)
    await writeFile(manifest, JSON.stringify({ format: "codevalanche.account-credential-authority-package.v1", executable: path.basename(exe), platform: "linux", arch: process.arch, exeSha256: createHash("sha256").update(bytes).digest("hex") }))
    await run(root, exe, manifest)
  } finally { await rm(root, { recursive: true, force: true }) }
}
const request = { operation: "secretProtect", userDataPath: "/fixture", applicationName: "creator-desktop", payload: ["transport-secret-α"] } as const
// The fake helper is a "#!node" script, which only a POSIX kernel can launch,
// and the transport under test is the Linux one. On Windows the spawn itself
// fails, so a case that needs the helper to run would prove nothing there (or
// pass for the wrong reason); those cases run on Linux and macOS only.
const needsPosixHelper = { skip: process.platform === "win32" ? "the fake Linux helper is a #! script; Windows cannot launch it" : false }
const env = (root: string) => ({ CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: root, PROVIDER_API_KEY: "must-not-be-inherited", HOME: os.homedir() })

test("the admitted helper receives secrets only on stdin and does not inherit provider tokens", needsPosixHelper, async () => {
  await fixture(`
    let text = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => text += chunk);
    process.stdin.on('end', () => {
      const request = JSON.parse(text);
      if (process.argv.length !== 2 || process.env.PROVIDER_API_KEY || request.applicationName !== 'creator-desktop' || request.userDataPath !== '/fixture') process.exit(3);
      process.stdout.write(JSON.stringify({ok:true, values:request.payload}));
    });
  `, async root => {
    assert.deepEqual(await createCodevalancheNativeSecretBatch({ env: env(root), platform: "linux" })(request), request.payload)
  })
})

test("manifest/hash mismatch cannot launch the helper", async () => {
  await fixture(`process.stdout.write(JSON.stringify({ok:true,values:['should-never-run']}))`, async (root, exe, manifest) => {
    const run = createCodevalancheNativeSecretBatch({ env: env(root), platform: "linux" })
    await writeFile(exe, `${await readFile(exe, "utf8")}\n// tamper`)
    await assert.rejects(run(request), /secret_at_rest_native_unavailable/u)
    const parsed = JSON.parse(await readFile(manifest, "utf8")); parsed.platform = "darwin"
    await writeFile(manifest, JSON.stringify(parsed))
    await assert.rejects(run(request), /secret_at_rest_native_unavailable/u)
  })
})

for (const [name, output, exit] of [["malformed JSON", "nope", 0], ["wrong cardinality", '{"ok":true,"values":[]}', 0], ["failed exit", '{"ok":true,"values":["value"]}', 2]] as const) {
  test(`the native transport rejects ${name}`, needsPosixHelper, async () => {
    await fixture(`process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(${JSON.stringify(output)}); process.exitCode=${exit}; });`, async root => {
      await assert.rejects(createCodevalancheNativeSecretBatch({ env: env(root), platform: "linux" })(request), /secret_at_rest_native_/u)
    })
  })
}
