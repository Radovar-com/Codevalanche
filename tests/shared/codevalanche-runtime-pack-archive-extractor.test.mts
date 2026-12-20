import assert from "node:assert/strict"
import test from "node:test"

import { resolveRuntimePackArchiveExtractor } from "../../lib/ai/runtimePackActivation.ts"

/**
 * Runtime pack extraction on Windows must spawn the system bsdtar, never
 * whatever `tar` PATH resolves to. Reproduced on the published
 * 0.2.0-dev.20260903-161811 binary (2026-09-03): with Git's usr\bin ahead of
 * System32 on PATH, `tar` was GNU tar, which reads `C:\...` as a remote host
 * ("Cannot connect to C: resolve failed"), and the install failed with an
 * opaque `runtime_pack_archive_extract_failed`.
 */

test("windows always extracts with the System32 bsdtar", () => {
  assert.equal(
    resolveRuntimePackArchiveExtractor({ SystemRoot: "D:\\WINNT" }, "win32"),
    "D:\\WINNT\\System32\\tar.exe",
  )
  assert.equal(
    resolveRuntimePackArchiveExtractor({ SYSTEMROOT: "C:\\WINDOWS" }, "win32"),
    "C:\\WINDOWS\\System32\\tar.exe",
  )
})

test("windows falls back to C:\\Windows when SystemRoot is absent", () => {
  assert.equal(resolveRuntimePackArchiveExtractor({}, "win32"), "C:\\Windows\\System32\\tar.exe")
})

test("other platforms keep the PATH tar", () => {
  assert.equal(resolveRuntimePackArchiveExtractor({ SystemRoot: "C:\\WINDOWS" }, "linux"), "tar")
  assert.equal(resolveRuntimePackArchiveExtractor({}, "darwin"), "tar")
})
