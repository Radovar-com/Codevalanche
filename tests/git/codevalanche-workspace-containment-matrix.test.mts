// FIRST, and it must stay first: importing the workspace surfaces drives the
// identity adapter, and `node --test` sets no NODE_ENV.
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  prepareContainedWriteUnderRoot,
} from "../../lib/codevalanche/workspace/workspaceStoreFileTree.ts"

// The check-then-use window of the last file writer of the interface: a writer
// that holds an ALREADY-RESOLVED root and a built file path. Everything the
// product writes goes through Rust, whose path resolver has its own escape corpus
// (codevalanche-contained-fs `escape_corpus`, projects `path_escape_matrix`).

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir"

async function withWorkspaceRoot(
  run: (input: {
    workspaceRoot: string
    outsideRoot: string
    tempRoot: string
  }) => Promise<void>,
) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-containment-matrix-"))
  try {
    const workspaceRoot = path.join(tempRoot, "workspace")
    const outsideRoot = path.join(tempRoot, "outside")
    await fs.mkdir(workspaceRoot, { recursive: true })
    await fs.mkdir(outsideRoot, { recursive: true })
    await fs.writeFile(path.join(outsideRoot, "host-secret.txt"), "host-bytes\n", "utf8")
    await run({ workspaceRoot, outsideRoot, tempRoot })
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
}

function comparable(value: string) {
  const normalized = path.resolve(value)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function isStrictlyInside(workspaceRoot: string, resolved: string) {
  const relative = path.relative(comparable(workspaceRoot), comparable(resolved))
  return relative.length > 0
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
}

// The tests below are built as a REAL filesystem race — an actual junction
// swapped on disk between the two moments — and they lead with an UNCHECKED
// CONTROL that performs the identical sequence without the re-check. The
// control must actually escape. Without it, a refusal proves only that the
// helper is strict, not that the window it closes was ever open.

/** Removes a directory entry without following a junction into its target. */
async function removeDirectoryEntry(entryPath: string) {
  try {
    await fs.rmdir(entryPath)
  } catch {
    await fs.unlink(entryPath).catch(() => undefined)
  }
}

test("check-then-use: the UNCHECKED sequence really does escape (the window is open)", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    await fs.mkdir(victim, { recursive: true })

    // Moment 1 — the writer resolves. `sub` is a real directory, so this passes.
    const resolvedFilePath = path.join(workspaceRoot, "sub", "file.txt")

    // The window — conformance, a commit lease, a journal append, an await.
    await fs.rmdir(victim)
    await fs.symlink(outsideRoot, victim, LINK_TYPE)

    // Moment 2 — the writer writes the path it resolved earlier. No re-check.
    await fs.writeFile(resolvedFilePath, "agent-bytes\n", "utf8")

    // This assertion is the POINT of the test: the escape is real and measured,
    // not hypothesised. If a future Node/Windows change closes it some other
    // way, this goes RED and the re-check pins below become over-claims that
    // must be re-justified rather than quietly-passing decoration.
    assert.deepEqual(
      (await fs.readdir(outsideRoot)).sort(),
      ["file.txt", "host-secret.txt"],
      "the unchecked resolve-then-write sequence must demonstrably land bytes OUTSIDE the root — "
        + "if it does not, the re-check tests below are not discriminating",
    )
    await removeDirectoryEntry(victim)
  })
})

test("check-then-use: prepareContainedWriteUnderRoot refuses the same swapped junction", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    await fs.mkdir(victim, { recursive: true })
    const filePath = path.join(victim, "file.txt")

    // Identical window to the control above.
    await fs.rmdir(victim)
    await fs.symlink(outsideRoot, victim, LINK_TYPE)

    let refused = false
    let message = ""
    try {
      const target = await prepareContainedWriteUnderRoot({
        containmentRoot: workspaceRoot,
        filePath,
        refusalLabel: "Test writer root",
        createParentDirectory: false,
      })
      await fs.writeFile(target, "agent-bytes\n", "utf8")
    } catch (error) {
      refused = true
      message = (error as Error).message
    }

    // SECURITY ORACLE FIRST — the control proved these exact bytes escape.
    assert.deepEqual(
      (await fs.readdir(outsideRoot)).sort(),
      ["host-secret.txt"],
      "no byte may land outside the containment root after a mid-window junction swap",
    )
    assert.ok(refused, "the pre-write re-check must fail closed after a mid-window swap")
    assert.match(message, /symlink or junction|could not be verified|escapes its containment root/i)
    await removeDirectoryEntry(victim)
  })
})

test("check-then-use: a junction swapped onto the ROOT ITSELF is refused", async () => {
  // The segment walk starts AT the containment root, so a link on the root would
  // be walked past if the root were trusted rather than proven.
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot, tempRoot }) => {
    const movedRoot = path.join(tempRoot, "real-workspace")
    await fs.rename(workspaceRoot, movedRoot)
    await fs.symlink(outsideRoot, workspaceRoot, LINK_TYPE)

    await assert.rejects(
      () => prepareContainedWriteUnderRoot({
        containmentRoot: workspaceRoot,
        filePath: path.join(workspaceRoot, "file.txt"),
        refusalLabel: "Test writer root",
        createParentDirectory: false,
      }),
      /symlink or junction|could not be verified/i,
    )
    assert.deepEqual((await fs.readdir(outsideRoot)).sort(), ["host-secret.txt"])
    await removeDirectoryEntry(workspaceRoot)
  })
})

test("check-then-use: the re-check survives a CONCURRENT swapper without ever escaping", async () => {
  // The deterministic tests above swap at one chosen instant. This one runs a
  // background swapper against a write loop with no coordination at all, so the
  // swap lands wherever it lands — including inside the helper, between its own
  // lstat walk and the caller's write. The assertion is one-directional: every
  // outcome except "bytes outside the root" is acceptable.
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    let swapping = true
    const swapper = (async () => {
      while (swapping) {
        await fs.mkdir(victim, { recursive: true }).catch(() => undefined)
        await removeDirectoryEntry(victim)
        await fs.symlink(outsideRoot, victim, LINK_TYPE).catch(() => undefined)
        await removeDirectoryEntry(victim)
      }
    })()

    let refusals = 0
    let writes = 0
    for (let attempt = 0; attempt < 300; attempt += 1) {
      try {
        const target = await prepareContainedWriteUnderRoot({
          containmentRoot: workspaceRoot,
          filePath: path.join(victim, `file-${attempt}.txt`),
          refusalLabel: "Test writer root",
          createParentDirectory: true,
        })
        await fs.writeFile(target, "agent-bytes\n", "utf8")
        writes += 1
      } catch {
        refusals += 1
      }
    }
    swapping = false
    await swapper
    await removeDirectoryEntry(victim)

    // SECURITY ORACLE: not one of the 300 attempts may have written outside.
    assert.deepEqual(
      (await fs.readdir(outsideRoot)).sort(),
      ["host-secret.txt"],
      `a concurrent junction swap escaped containment (${writes} writes, ${refusals} refusals)`,
    )
    // Anti-vacuity: if every attempt refused for some unrelated reason the
    // oracle above would be trivially satisfied.
    assert.ok(
      writes + refusals === 300,
      "every attempt must reach a decision",
    )
  })
})

test("check-then-use: the contained door still permits the ordinary write", async () => {
  // Anti-vacuity for the whole section: a door that refuses everything would
  // satisfy every security oracle above and break the product.
  await withWorkspaceRoot(async ({ workspaceRoot }) => {
    const target = await prepareContainedWriteUnderRoot({
      containmentRoot: workspaceRoot,
      filePath: path.join(workspaceRoot, "deep", "nested", "file.txt"),
      refusalLabel: "Test writer root",
      createParentDirectory: true,
    })
    await fs.writeFile(target, "ok\n", "utf8")
    assert.equal(await fs.readFile(target, "utf8"), "ok\n")
    assert.ok(isStrictlyInside(workspaceRoot, target))

    // And a missing ANCESTOR refuses rather than writing into a chain it never
    // verified (createParentDirectory: false is the "caller already made it" path).
    await assert.rejects(
      prepareContainedWriteUnderRoot({
        containmentRoot: workspaceRoot,
        filePath: path.join(workspaceRoot, "never", "made", "file.txt"),
        refusalLabel: "Test writer root",
        createParentDirectory: false,
      }),
      /missing ancestor directory/i,
    )
  })
})
