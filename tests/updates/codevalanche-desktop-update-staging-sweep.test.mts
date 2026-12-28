import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

test("the Rust clear operation addresses only the expected digest partial and destination", async () => {
  const rust = await readFile(
    "desktop/native/rust/downloader/codevalanche-downloader/src/lib.rs",
    "utf8",
  )
  const clear = rust.match(/pub fn clear_sha512_staging[\s\S]*?\n\}/u)?.[0] ?? ""
  assert.match(clear, /job\.staging_path\(\)/u)
  assert.match(clear, /job\.destination_path\.clone\(\)/u)
  assert.doesNotMatch(clear, /remove_dir_all/u)
})
