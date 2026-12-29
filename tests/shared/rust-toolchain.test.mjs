import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import ts from "typescript"
import { rustEnvironment, rustVersion } from "../../scripts/rust-toolchain.mjs"

const root = path.resolve(import.meta.dirname, "../..")
const pin = "desktop/native/rust/rust-toolchain.toml"

test("the version is the one the native workspace names", () => {
  assert.ok(readFileSync(path.join(root, pin), "utf8").includes(`channel = "${rustVersion()}"`))
  using temporary = mkdtempDisposableSync(path.join(os.tmpdir(), "cv-rust-pin-"))
  mkdirSync(path.join(temporary.path, path.dirname(pin)), { recursive: true })
  writeFileSync(path.join(temporary.path, pin), '[toolchain]\nchannel = "9.8.7"\n')
  assert.equal(rustVersion(temporary.path), "9.8.7")
  writeFileSync(path.join(temporary.path, pin), "[toolchain]\n")
  assert.throws(() => rustVersion(temporary.path), /names no Rust version/u)
})

test("an inherited different toolchain is replaced in a copy", () => {
  const inherited = { PATH: "kept", RUSTUP_TOOLCHAIN: "1.99.0" }
  assert.deepEqual(rustEnvironment(inherited), { PATH: "kept", RUSTUP_TOOLCHAIN: rustVersion() })
  assert.equal(inherited.RUSTUP_TOOLCHAIN, "1.99.0")
  assert.equal(rustEnvironment().RUSTUP_TOOLCHAIN, rustVersion())
})

// These folders have a rust-toolchain.toml at or above them.
const pinnedFolder = /["'](?:desktop["'], ["'])?native["'], ["']rust["']|desktop\/native\/rust|desktop\/src-tauri/u

// Calls that name cargo or rustc and neither pin the version nor start in a pinned folder.
// A computed program name (`cargoPath`) is outside what this reading can see.
function unpinned(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const declared = new Map(), calls = []
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declared.set(node.name.text, node.initializer.getText())
    if (ts.isFunctionDeclaration(node) && node.name) declared.set(node.name.text, node.getText())
    if (ts.isCallExpression(node) && ts.isStringLiteralLike(node.arguments[0] ?? node)
      && /^(?:cargo|rustc)$/u.test(node.arguments[0].text)
      && node.arguments[1] && !ts.isStringLiteralLike(node.arguments[1])) calls.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return calls.filter(call => {
    // The call itself, the local functions it goes through and the names its folder is built from.
    const evidence = (value, depth, seen = new Set()) => value + [...value.matchAll(/[A-Za-z_$][\w$]*/gu)].map(([name]) => {
      if (depth === 0 || seen.has(name) || !declared.has(name)) return ""
      seen.add(name)
      return "\n" + evidence(declared.get(name), depth - 1, seen)
    }).join("")
    const options = call.arguments.filter(ts.isObjectLiteralExpression).flatMap(node => node.properties)
    const option = name => options.filter(node => node.name?.getText() === name).map(node => node.getText()).join("\n")
    const helper = ts.isIdentifier(call.expression) ? evidence(declared.get(call.expression.text) ?? "", 1) : ""
    return !/rustEnvironment\(/u.test(option("env") + helper)
      && !/`\+\$\{rustVersion/u.test(call.arguments[1].getText() + helper)
      && !pinnedFolder.test(evidence(option("cwd"), 3))
  }).map(call => `${file}:${source.getLineAndCharacterOfPosition(call.getStart()).line + 1}`)
}

test("no script starts cargo or rustc with the PC's default Rust", () => {
  assert.deepEqual(unpinned("a.mjs", 'spawnSync("cargo", ["test"], { cwd: root })'), ["a.mjs:1"])
  assert.deepEqual(unpinned("a.mjs", 'function run(p, a) { spawnSync(p, a) }\nrun("rustc", args)'), ["a.mjs:2"])
  assert.deepEqual(unpinned("a.mjs", 'spawnSync("cargo", args, { env: rustEnvironment() })'), [])
  assert.deepEqual(unpinned("a.mjs", 'const dir = path.join(root, "desktop/native/rust")\nspawnSync("cargo", args, { cwd: dir })'), [])

  // The caller of each of these hands over the pinned environment.
  const handed = [
    "scripts/contracts/native-reply-exports.mjs", // run() of check-agent-actions.mjs
    "scripts/testing/rustc-local.mjs", // its callers choose the folder or the environment
    "scripts/release/third-party-notices/codevalanche-desktop-third-party-notices.mjs", // `pinned`
  ]
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "scripts"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(file => /\.[cm]?[jt]s$/u.test(file) && existsSync(path.join(root, file)))
  const found = files.flatMap(file => {
    const text = readFileSync(path.join(root, file), "utf8")
    return /["'`](?:cargo|rustc)["'`]/u.test(text) ? unpinned(file, text) : []
  })
  assert.deepEqual(found.filter(line => !handed.includes(line.replace(/:\d+$/u, ""))), [])
  for (const file of handed) assert.ok(found.some(line => line.startsWith(file + ":")), `${file} no longer needs its exception`)
})
