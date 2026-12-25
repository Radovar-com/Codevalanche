import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

// Every file the preparation script reaches through relative imports, as
// repository paths, so the isolated tree follows the script when it gains an
// import instead of failing on a hand-kept list.
async function relativeImportClosure(entry: string): Promise<string[]> {
  const seen = new Set<string>()
  const pending = [path.normalize(entry)]
  while (pending.length) {
    const file = pending.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const { fileName } of ts.preProcessFile(await readFile(file, "utf8"), true, true).importedFiles) {
      if (fileName.startsWith(".")) pending.push(path.relative(process.cwd(), path.resolve(path.dirname(file), fileName)))
    }
  }
  return [...seen].sort()
}

// The compiler boundary is substituted; the real preparation script and its
// copy/hash/manifest behavior run in an isolated tree. This is no native build.
// Linux only: the compiler stand-in is a "#!node" script found on PATH as
// "cargo", and the manifest must say linux.
test("Linux packaging accepts the host and preserves staged executable bytes and hash", { skip: process.platform === "linux" ? false : "Linux packaging runs on a Linux host" }, async () => {
  // Inside the checkout (.creator/ is ignored), so the copied scripts still
  // resolve their packages (zod, through lib/config) from its node_modules.
  await mkdir(path.resolve(".creator"), { recursive: true })
  const root = await mkdtemp(path.join(path.resolve(".creator"), "astra122-secret-package-"))
  try {
    await mkdir(path.join(root, "bin")); await mkdir(path.join(root, "desktop/native/rust"), { recursive: true })
    for (const file of await relativeImportClosure("scripts/prepare-codevalanche-account-credential-authority-package.mjs")) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await copyFile(path.resolve(file), path.join(root, file))
    }
    const cargo = path.join(root, "bin", "cargo")
    await writeFile(cargo, `#!${process.execPath}\nconst fs=process.getBuiltinModule('node:fs'); const path=process.getBuiltinModule('node:path'); fs.mkdirSync(path.join(process.env.CARGO_TARGET_DIR,'release'),{recursive:true}); fs.writeFileSync(path.join(process.env.CARGO_TARGET_DIR,'release','codevalanche-account-credential-authority'),'compiler-fixture-binary'); fs.writeFileSync(path.join(process.cwd(),'cargo-args.json'),JSON.stringify(process.argv.slice(2)));\n`)
    await chmod(cargo, 0o700)
    const result = spawnSync(process.execPath, [path.join(root, "scripts/prepare-codevalanche-account-credential-authority-package.mjs")], { encoding: "utf8", env: { PATH: path.join(root, "bin"), CARGO_TARGET_DIR: path.join(root, "target") } })
    assert.equal(result.status, 0, result.stderr)
    const packageRoot = path.join(root, ".creator/account-credential-authority-package")
    const manifest = JSON.parse(await readFile(path.join(packageRoot, "codevalanche-account-credential-authority-package.json"), "utf8"))
    assert.equal(manifest.platform, "linux")
    assert.equal(manifest.arch, process.arch)
    assert.equal(manifest.executable, "codevalanche-account-credential-authority")
    const bytes = await readFile(path.join(packageRoot, manifest.executable))
    assert.equal(bytes.toString(), "compiler-fixture-binary")
    assert.equal(manifest.exeSha256, createHash("sha256").update(bytes).digest("hex"))
    assert.deepEqual(JSON.parse(await readFile(path.join(root, "desktop/native/rust/cargo-args.json"), "utf8")), ["build", "--release", "-p", "codevalanche-account-credential-authority"])
  } finally { await rm(root, { recursive: true, force: true }) }
})
