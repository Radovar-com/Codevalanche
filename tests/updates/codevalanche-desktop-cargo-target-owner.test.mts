import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const ownerScript = path.join(repositoryRoot, "scripts/codevalanche-desktop-cargo-target-owner.mjs")
const load = () => import(pathToFileURL(ownerScript).href)

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-target-owner-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [first, second] = ["first", "second"].map(name => path.join(root, name))
  mkdirSync(first)
  mkdirSync(second)
  return { root, first, second, target: path.join(root, "target") }
}

for (const [platform, firstCompile] of [["windows", "checkJournalBudget(repoRoot"], ["linux", "runNode(["]]) {
  test(`the ${platform} installer build checks who owns the target folder before it compiles anything`, () => {
    const source = readFileSync(path.join(repositoryRoot, `scripts/build-codevalanche-desktop-tauri-${platform}.mjs`), "utf8")
    const resolved = source.indexOf("baseBuildEnv.CARGO_TARGET_DIR = path.resolve(")
    const claimed = source.indexOf("claimCodevalancheInstallerCargoTarget({ repoRoot, targetDirectory: baseBuildEnv.CARGO_TARGET_DIR })")
    const compiled = source.indexOf(firstCompile)
    assert.ok(resolved > 0 && compiled > 0, "the build script still resolves a target folder and compiles")
    assert.ok(claimed > resolved && claimed < compiled, "the installer build never checks which checkout filled its target folder")
  })
}

test("a new folder is claimed and the same checkout can build in it again", async (t) => {
  const { claimCodevalancheInstallerCargoTarget: claim } = await load()
  const { root, first, target } = fixture(t)
  claim({ repoRoot: first, targetDirectory: target })
  mkdirSync(path.join(target, "release"))
  claim({ repoRoot: first, targetDirectory: target })
  assert.deepEqual(readdirSync(root).sort(), ["first", "second", "target"], "no draft is left beside the folder")
})

test("a folder filled by another or an unknown checkout is refused and left untouched", async (t) => {
  const { claimCodevalancheInstallerCargoTarget: claim, CARGO_TARGET_OWNER_FILE } = await load()
  const { first, second, target } = fixture(t)
  mkdirSync(path.join(target, "release"), { recursive: true })
  assert.throws(() => claim({ repoRoot: first, targetDirectory: target }), /already holds files/u)
  assert.deepEqual(readdirSync(target), ["release"])

  rmSync(path.join(target, "release"), { recursive: true })
  claim({ repoRoot: first, targetDirectory: target })
  assert.throws(() => claim({ repoRoot: second, targetDirectory: target }), /belongs to another checkout/u)
  claim({ repoRoot: first, targetDirectory: target })

  writeFileSync(path.join(target, CARGO_TARGET_OWNER_FILE), "{")
  assert.throws(() => claim({ repoRoot: first, targetDirectory: target }), /cannot be read/u)
})

// The build queue names the checkout in this file before it starts the build.
test("a folder the build queue gave to this checkout needs no claim, and nobody else's is accepted", async (t) => {
  const { claimCodevalancheInstallerCargoTarget: claim, CARGO_TARGET_OWNER_FILE } = await load()
  const { root, first, second } = fixture(t)
  const folder = (name: string, queueNote: string | null, files: string[]) => {
    const target = path.join(root, name)
    mkdirSync(target)
    for (const file of files) mkdirSync(path.join(target, file))
    if (queueNote !== null) writeFileSync(path.join(target, ".copie-de-lucru"), queueNote)
    return target
  }
  symlinkSync(first, path.join(root, "first-alias"), "junction")

  const same = folder("same", first, ["release"])
  claim({ repoRoot: first, targetDirectory: same })
  claim({ repoRoot: first, targetDirectory: same })
  claim({ repoRoot: first, targetDirectory: folder("alias", path.join(root, "first-alias") + "\n", ["release"]) })
  claim({ repoRoot: first, targetDirectory: folder("empty", null, []) })

  const others = folder("others", second, ["release"])
  assert.throws(() => claim({ repoRoot: first, targetDirectory: others }), /belongs to another checkout/u)
  assert.equal(existsSync(path.join(others, CARGO_TARGET_OWNER_FILE)), false, "a refused folder is left untouched")
  assert.throws(() => claim({ repoRoot: first, targetDirectory: folder("others-only-note", second, []) }), /belongs to another checkout/u)
  assert.throws(() => claim({ repoRoot: first, targetDirectory: folder("gone", path.join(root, "gone-checkout"), []) }), /belongs to another checkout/u)
  assert.throws(() => claim({ repoRoot: first, targetDirectory: folder("blank", "", []) }), /cannot be read/u)
  assert.throws(() => claim({ repoRoot: first, targetDirectory: folder("unmarked", null, ["release"]) }), /already holds files/u)

  // Both files must agree: one of them naming somebody else is enough to stop.
  writeFileSync(path.join(same, ".copie-de-lucru"), second)
  assert.throws(() => claim({ repoRoot: first, targetDirectory: same }), /belongs to another checkout/u)
})

test("an alias of the checkout or of the folder is the same checkout and folder", async (t) => {
  const { claimCodevalancheInstallerCargoTarget: claim } = await load()
  const { root, first, second, target } = fixture(t)
  mkdirSync(target)
  symlinkSync(target, path.join(root, "target-alias"), "junction")
  symlinkSync(first, path.join(root, "first-alias"), "junction")
  claim({ repoRoot: first, targetDirectory: path.join(root, "target-alias") })
  claim({ repoRoot: path.join(root, "first-alias"), targetDirectory: target })
  assert.throws(() => claim({ repoRoot: second, targetDirectory: path.join(root, "target-alias") }), /belongs to another checkout/u)
})

test("when several checkouts start together exactly one gets the folder", async (t) => {
  const { root, target } = fixture(t)
  const program = `import { claimCodevalancheInstallerCargoTarget as claim } from ${JSON.stringify(pathToFileURL(ownerScript).href)}
    process.stdout.write("ready"); process.stdin.once("data", () => {
      try { claim({ repoRoot: process.argv[1], targetDirectory: process.argv[2] }); process.exit(0) }
      catch (error) { process.stderr.write(error.message); process.exit(/belongs to another checkout/.test(error.message) ? 3 : 4) }
    })`
  const starts = Array.from({ length: 6 }, (_, index) => {
    const checkout = path.join(root, `checkout-${index}`)
    mkdirSync(checkout)
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, checkout, target], { windowsHide: true })
    return {
      child,
      ready: new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => resolve())
        child.once("close", () => reject(new Error("a build stopped before it was asked to start")))
      }),
      code: new Promise<number | null>(resolve => child.once("close", resolve)),
    }
  })
  await Promise.all(starts.map(start => start.ready))
  for (const start of starts) start.child.stdin.write("go")
  const codes = await Promise.all(starts.map(start => start.code))
  assert.deepEqual(codes.sort(), [0, 3, 3, 3, 3, 3])
  assert.ok(existsSync(target))
})
