import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

// The compiler boundary is substituted; the real preparation script and its
// copy/hash/manifest behavior run in an isolated tree. This is no native build.
test("Linux packaging accepts the host and preserves staged executable bytes and hash", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "astra122-secret-package-"))
  try {
    await mkdir(path.join(root, "scripts")); await mkdir(path.join(root, "bin")); await mkdir(path.join(root, "desktop/native/rust"), { recursive: true })
    for (const name of ["prepare-codevalanche-account-credential-authority-package.mjs", "codevalanche-desktop-cargo-target.mjs", "codevalanche-desktop-build-env.mjs"]) {
      await copyFile(path.resolve("scripts", name), path.join(root, "scripts", name))
    }
    const cargo = path.join(root, "bin", "cargo")
    await writeFile(cargo, `#!${process.execPath}\nconst fs=require('node:fs'); const path=require('node:path'); fs.mkdirSync(path.join(process.env.CARGO_TARGET_DIR,'release'),{recursive:true}); fs.writeFileSync(path.join(process.env.CARGO_TARGET_DIR,'release','codevalanche-account-credential-authority'),'compiler-fixture-binary'); fs.writeFileSync(path.join(process.cwd(),'cargo-args.json'),JSON.stringify(process.argv.slice(2)));\n`)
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
