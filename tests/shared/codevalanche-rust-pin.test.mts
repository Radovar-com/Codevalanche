import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const channel = (file: string) => /^channel = "([^"]+)"/mu.exec(readFileSync(file, "utf8"))?.[1]

test("the engine and the desktop shell build with the same pinned Rust", () => {
  // Without a pin of its own the shell used whatever Rust the PC had by default.
  const engine = channel("desktop/native/rust/rust-toolchain.toml")
  assert.equal(channel("desktop/src-tauri/rust-toolchain.toml"), engine)
  assert.match(engine ?? "", /^\d+\.\d+\.\d+$/u)
  // 1.98.1 and 1.99.1 fixed miscompilations (vtables, x86_64 FFI bool).
  const [, minor] = engine!.split(".").map(Number)
  assert.ok(minor >= 100, engine)
})
