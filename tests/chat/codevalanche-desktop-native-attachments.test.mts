import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  collectExpiredCodevalancheDesktopNativeAttachmentRuns,
  CodevalancheDesktopNativeAttachmentError,
  materializeCodevalancheDesktopNativeAttachments,
} from "../../lib/desktop/chat/codevalancheDesktopNativeAttachments.ts"
import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from
  "../../lib/codevalanche/workspace/schemas/shared.ts"
import * as workspaceChatAttachments from "../../lib/codevalanche/workspace/workspaceChatAttachments.ts"
import * as workspaceChatAttachmentsCore from "../../lib/codevalanche/workspace/workspaceChatAttachmentsCore.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from
  "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"

const { createCodevalancheWorkspaceChatAttachment } = workspaceChatAttachments

const REAL_ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lcB6WQAAAABJRU5ErkJggg=="

function assertNativeAttachmentCoreParity(wrapper: unknown, core: unknown): void {
  assert.equal(wrapper, core, "the compatibility module must re-export the exact native resolver")
}

test("native attachment split preserves the exact resolver and rejects divergent compatibility exports", () => {
  assertNativeAttachmentCoreParity(
    workspaceChatAttachments.resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun,
    workspaceChatAttachmentsCore.resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun,
  )
  assertNativeAttachmentCoreParity(
    workspaceChatAttachments.readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun,
    workspaceChatAttachmentsCore.readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun,
  )
  assert.throws(
    () => assertNativeAttachmentCoreParity(
      () => [],
      workspaceChatAttachmentsCore.resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun,
    ),
    /re-export the exact native resolver/u,
  )
})

function sha256(value: Uint8Array | string) {
  return createHash("sha256").update(value).digest("hex")
}

async function createNativeAttachmentWorkspace(prefix: string) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const workspace = await createCodevalancheWorkspace({
    name: "Native Attachments",
    templateId: "general_code_project",
    brief: "Deliver verified attachment files to native runs.",
  })
  return {
    tempRoot,
    workspace,
    async [Symbol.asyncDispose]() {},
    async cleanup() {
      delete process.env.CODEVALANCHE_WORKSPACE_ROOT
      delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
      await fs.rm(tempRoot, { recursive: true, force: true })
    },
  }
}

async function readNativeAttachmentIndex(workspaceRoot: string) {
  const indexPath = path.join(workspaceRoot, ".creator", "chat-attachments", "index.json")
  return JSON.parse(await fs.readFile(indexPath, "utf8")) as {
    attachments: Array<{
      id: string
      batchId: string
      runId: string | null
      consumedAt: string | null
      fileName: string
      mimeType: string
      sizeBytes: number
      assetRelativePath: string
    }>
  }
}

async function writeNativeAttachmentIndex(
  workspaceRoot: string,
  index: Awaited<ReturnType<typeof readNativeAttachmentIndex>>,
) {
  const indexPath = path.join(workspaceRoot, ".creator", "chat-attachments", "index.json")
  await fs.writeFile(indexPath, JSON.stringify(index), "utf8")
}

test("native attachments materialize byte-identical run-bound files without preview truncation", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-")
  try {
    const pngBytes = Buffer.from(REAL_ONE_PIXEL_PNG_BASE64, "base64")
    const bigText = "Requirement line.\n".repeat(3_000)
    const bigTextBytes = Buffer.from(bigText, "utf8")
    assert.ok(bigTextBytes.byteLength > 12_000, "fixture must exceed the 12k preview limit")
    const docxBytes = Buffer.from("PK raw docx bytes kept verbatim for native runs")

    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_native_batch",
      fileName: "mockup.png",
      mimeType: "image/png",
      contentBase64: pngBytes.toString("base64"),
    })
    const text = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_native_batch",
      fileName: "requirements.txt",
      mimeType: "text/plain",
      contentBase64: bigTextBytes.toString("base64"),
    })
    const docx = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_native_batch",
      fileName: "spec.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      contentBase64: docxBytes.toString("base64"),
    })

    const materialized = await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_native_1",
      attachmentBatchId: "cab_native_batch",
      attachmentIds: [png.id, text.id, docx.id],
    })

    assert.equal(materialized.length, 3)
    assert.deepEqual(materialized.map((entry) => entry.id), [png.id, text.id, docx.id])
    const [pngFile, textFile, docxFile] = materialized
    assert.equal(pngFile.kind, "image")
    assert.equal(pngFile.mimeType, "image/png")
    assert.equal(textFile.kind, "document")
    assert.equal(docxFile.kind, "document")

    const nativeDir = path.join(
      env.workspace.rootDir,
      ".creator",
      "chat-attachments",
      "native",
      "run_native_1",
    )
    for (const entry of materialized) {
      assert.ok(
        path.resolve(entry.absolutePath).startsWith(path.resolve(nativeDir) + path.sep),
        `materialized path stays run-bound: ${entry.absolutePath}`,
      )
      assert.equal(entry.workspaceRelativePath.includes(".."), false)
      assert.equal(entry.workspaceRelativePath.includes("\\"), false)
      assert.ok(entry.workspaceRelativePath.startsWith(".creator/chat-attachments/native/run_native_1/"))
      assert.equal(
        path.resolve(env.workspace.rootDir, entry.workspaceRelativePath),
        path.resolve(entry.absolutePath),
      )
    }

    const pngOnDisk = await fs.readFile(pngFile.absolutePath)
    assert.equal(sha256(pngOnDisk), sha256(pngBytes), "png bytes are identical")
    const textOnDisk = await fs.readFile(textFile.absolutePath)
    assert.equal(textOnDisk.byteLength, bigTextBytes.byteLength, "no 12k truncation of real bytes")
    assert.equal(sha256(textOnDisk), sha256(bigTextBytes))
    const docxOnDisk = await fs.readFile(docxFile.absolutePath)
    assert.equal(sha256(docxOnDisk), sha256(docxBytes), "docx bytes are not extracted or rewritten")

    const index = await readNativeAttachmentIndex(env.workspace.rootDir)
    for (const id of [png.id, text.id, docx.id]) {
      const entry = index.attachments.find((candidate) => candidate.id === id)
      assert.ok(entry, `index entry ${id}`)
      assert.equal(entry!.runId, "run_native_1", "attachment is consumed by the native run")
      assert.ok(entry!.consumedAt, "consumedAt is stamped")
    }
  } finally {
    await env.cleanup()
  }
})

test("native attachment summary reads are metadata-only and never mutate prior consumption", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachment-summaries-")
  try {
    const attachment = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_summary",
      fileName: "brief.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("metadata survives without asset bytes").toString("base64"),
    })
    await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_summary",
      attachmentBatchId: "cab_summary",
      attachmentIds: [attachment.id],
    })
    const indexPath = path.join(env.workspace.rootDir, ".creator", "chat-attachments", "index.json")
    const before = await fs.readFile(indexPath, "utf8")
    const parsed = JSON.parse(before) as {
      attachments: Array<{ id: string; assetRelativePath: string }>
    }
    const stored = parsed.attachments.find((candidate) => candidate.id === attachment.id)
    assert.ok(stored)
    await fs.rm(path.join(env.workspace.rootDir, stored.assetRelativePath))

    const readSummaries = (
      workspaceChatAttachments as typeof workspaceChatAttachments & {
        readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun?: (input: {
          workspaceRoot: string
          runId: string
          batchId?: string | null
          attachmentIds?: string[]
        }) => Promise<unknown>
      }
    ).readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun
    const summaries = await readSummaries?.({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_summary",
      batchId: "cab_summary",
      attachmentIds: [attachment.id],
    })
    const after = await fs.readFile(indexPath, "utf8")

    assert.deepEqual(summaries, [attachment])
    assert.equal(after, before)
  } finally {
    await env.cleanup()
  }
})

test("native attachments are idempotent per run and honor batch retry semantics", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-retry-")
  try {
    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_retry",
      fileName: "shot.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })

    const first = await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_first",
      attachmentBatchId: "cab_retry",
      attachmentIds: [png.id, png.id],
    })
    assert.equal(first.length, 1, "duplicate ids are deduplicated")

    const again = await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_first",
      attachmentBatchId: "cab_retry",
      attachmentIds: [png.id],
    })
    assert.deepEqual(again.map((entry) => entry.absolutePath), first.map((entry) => entry.absolutePath))

    const retriedRun = await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_retry",
      attachmentBatchId: "cab_retry",
      attachmentIds: [png.id],
    })
    assert.ok(retriedRun[0]!.absolutePath.includes("run_retry"))

    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_other",
        attachmentBatchId: "cab_other_batch",
        attachmentIds: [png.id],
      }),
      (error: unknown) => error instanceof CodevalancheDesktopNativeAttachmentError,
      "a different batch cannot re-consume the attachment",
    )
  } finally {
    await env.cleanup()
  }
})

test("native attachments fail closed before provider start on invalid identity", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-invalid-")
  try {
    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_invalid",
      fileName: "shot.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })

    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_unknown",
        attachmentBatchId: "cab_invalid",
        attachmentIds: ["cwaa_does_not_exist"],
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError && error.code === "attachment_not_found",
    )

    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_wrong_batch",
        attachmentBatchId: "cab_some_other",
        attachmentIds: [png.id],
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError && error.code === "attachment_not_found",
    )

    // The count comes from the cap, not from a literal. `fc8d7c1e5` raised the
    // cap from 8 to 12 and the literal 9 stopped being over the limit, so this
    // case stopped testing the limit and started testing the lookup underneath
    // it — while still passing for a while, because both refusals are rejections.
    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_over_limit",
        attachmentBatchId: "cab_invalid",
        attachmentIds: Array.from(
          { length: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT + 1 },
          (_, index) => `cwaa_${index}`,
        ),
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError && error.code === "invalid_attachment",
    )

    // And the boundary is AT the cap, not below it: exactly `MAX` ids get past
    // the identity check and are refused by the lookup instead. Without this the
    // case above would still pass if the cap fell to one.
    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_at_limit",
        attachmentBatchId: "cab_invalid",
        attachmentIds: Array.from(
          { length: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT },
          (_, index) => `cwaa_${index}`,
        ),
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError && error.code === "attachment_not_found",
    )

    const nativeRoot = path.join(env.workspace.rootDir, ".creator", "chat-attachments", "native")
    const nativeEntries = await fs.readdir(nativeRoot).catch(() => [])
    assert.deepEqual(
      nativeEntries.filter((entry) => entry !== "run_first"),
      [],
      "no run files are materialized for failed resolutions",
    )

    const index = await readNativeAttachmentIndex(env.workspace.rootDir)
    const stored = index.attachments.find((candidate) => candidate.id === png.id)
    assert.equal(stored!.runId, null, "failed resolutions do not consume the attachment")

    await fs.rm(path.join(env.workspace.rootDir, stored!.assetRelativePath), { force: true })
    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_missing_asset",
        attachmentBatchId: "cab_invalid",
        attachmentIds: [png.id],
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError && error.code === "attachment_not_found",
      "missing stored bytes fail before provider start",
    )
  } finally {
    await env.cleanup()
  }
})

test("native attachments sanitize hostile names and refuse escapes", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-hostile-")
  try {
    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_hostile",
      fileName: "innocent.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })

    const index = await readNativeAttachmentIndex(env.workspace.rootDir)
    const entry = index.attachments.find((candidate) => candidate.id === png.id)!
    entry.fileName = "..\\..\\evil.png"
    await writeNativeAttachmentIndex(env.workspace.rootDir, index)

    const materialized = await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_hostile",
      attachmentBatchId: "cab_hostile",
      attachmentIds: [png.id],
    })
    const nativeDir = path.join(
      env.workspace.rootDir,
      ".creator",
      "chat-attachments",
      "native",
      "run_hostile",
    )
    assert.ok(path.resolve(materialized[0]!.absolutePath).startsWith(path.resolve(nativeDir) + path.sep))
    assert.equal(materialized[0]!.workspaceRelativePath.includes(".."), false)
    const outsideEvil = await fs.stat(path.join(env.workspace.rootDir, "..", "evil.png")).catch(() => null)
    assert.equal(outsideEvil, null, "no file escapes the workspace")

    const hostileAsset = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_hostile",
      fileName: "second.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })
    const tampered = await readNativeAttachmentIndex(env.workspace.rootDir)
    const tamperedEntry = tampered.attachments.find((candidate) => candidate.id === hostileAsset.id)!
    tamperedEntry.assetRelativePath = ".creator/../../outside-bytes.b64"
    await writeNativeAttachmentIndex(env.workspace.rootDir, tampered)
    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_hostile_asset",
        attachmentBatchId: "cab_hostile",
        attachmentIds: [hostileAsset.id],
      }),
      undefined,
      "asset path escapes are refused",
    )
  } finally {
    await env.cleanup()
  }
})

test("native attachments refuse MIME/extension mismatch, unknown MIME, and size tampering", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-mime-")
  try {
    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_mime",
      fileName: "shot.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })

    const mismatch = await readNativeAttachmentIndex(env.workspace.rootDir)
    mismatch.attachments.find((candidate) => candidate.id === png.id)!.fileName = "shot.pdf"
    await writeNativeAttachmentIndex(env.workspace.rootDir, mismatch)
    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_mismatch",
        attachmentBatchId: "cab_mime",
        attachmentIds: [png.id],
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError &&
        error.code === "attachment_mime_extension_mismatch",
    )

    const unknownMime = await readNativeAttachmentIndex(env.workspace.rootDir)
    const unknownEntry = unknownMime.attachments.find((candidate) => candidate.id === png.id)!
    unknownEntry.fileName = "shot.bin"
    unknownEntry.mimeType = "application/octet-stream"
    await writeNativeAttachmentIndex(env.workspace.rootDir, unknownMime)
    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_unknown_mime",
        attachmentBatchId: "cab_mime",
        attachmentIds: [png.id],
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError && error.code === "invalid_attachment",
      "unknown binary is never converted into a deliverable type",
    )

    const sizeTamper = await readNativeAttachmentIndex(env.workspace.rootDir)
    const sizeEntry = sizeTamper.attachments.find((candidate) => candidate.id === png.id)!
    sizeEntry.fileName = "shot.png"
    sizeEntry.mimeType = "image/png"
    sizeEntry.sizeBytes = 999_999
    await writeNativeAttachmentIndex(env.workspace.rootDir, sizeTamper)
    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_size",
        attachmentBatchId: "cab_mime",
        attachmentIds: [png.id],
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError && error.code === "attachment_size_mismatch",
    )
  } finally {
    await env.cleanup()
  }
})

test("native attachments refuse a linked materialization directory", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-link-")
  try {
    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_link",
      fileName: "shot.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })

    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-native-outside-"))
    const nativeRoot = path.join(env.workspace.rootDir, ".creator", "chat-attachments", "native")
    await fs.mkdir(nativeRoot, { recursive: true })
    const linkedRunDir = path.join(nativeRoot, "run_linked")
    await fs.symlink(outside, linkedRunDir, "junction")
    try {
      await assert.rejects(
        materializeCodevalancheDesktopNativeAttachments({
          workspaceRoot: env.workspace.rootDir,
          runId: "run_linked",
          attachmentBatchId: "cab_link",
          attachmentIds: [png.id],
        }),
        undefined,
        "junction/symlink run directories are refused",
      )
      const escaped = await fs.readdir(outside)
      assert.deepEqual(escaped, [], "no bytes are written through the link")
    } finally {
      await fs.rm(linkedRunDir, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  } finally {
    await env.cleanup()
  }
})

test("native attachments keep real code/data extensions and reject disguised binaries", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-code-")
  try {
    const source = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_code",
      fileName: "app.ts",
      mimeType: "text/plain",
      contentBase64: Buffer.from("export const codevalanche = true\n").toString("base64"),
    })
    const dataFile = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_code",
      fileName: "seed.yaml",
      mimeType: "text/plain",
      contentBase64: Buffer.from("conversations:\n  - id: 1\n").toString("base64"),
    })

    const materialized = await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_code",
      attachmentBatchId: "cab_code",
      attachmentIds: [source.id, dataFile.id],
    })
    assert.ok(materialized[0]!.workspaceRelativePath.endsWith(`${source.id}-app.ts`))
    assert.ok(materialized[1]!.workspaceRelativePath.endsWith(`${dataFile.id}-seed.yaml`))

    // An executable name declared as text is now refused by the upload
    // authority, so it never reaches the index in the first place.
    await assert.rejects(
      createCodevalancheWorkspaceChatAttachment({
        workspaceId: env.workspace.id,
        batchId: "cab_code",
        fileName: "tool.exe",
        mimeType: "text/plain",
        contentBase64: Buffer.from("MZ binary payload").toString("base64"),
      }),
      /Attachment "tool\.exe": extension \.exe does not match the declared type text\/plain/,
      "an executable name is never stored as a text attachment",
    )

    // The delivery guard still has to hold on its own, for entries written to
    // the index before the upload authority checked any of this. Renaming a
    // stored entry in place is exactly the shape such a legacy row has.
    const legacy = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_code",
      fileName: "tool.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("MZ binary payload").toString("base64"),
    })
    const indexPath = path.join(env.workspace.rootDir, ".creator", "chat-attachments", "index.json")
    const storedIndex = JSON.parse(await fs.readFile(indexPath, "utf8")) as {
      attachments: Array<{ id: string; fileName: string }>
    }
    for (const entry of storedIndex.attachments) {
      if (entry.id === legacy.id) entry.fileName = "tool.exe"
    }
    await fs.writeFile(indexPath, JSON.stringify(storedIndex), "utf8")

    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_disguised",
        attachmentBatchId: "cab_code",
        attachmentIds: [legacy.id],
      }),
      (error: unknown) =>
        error instanceof CodevalancheDesktopNativeAttachmentError &&
        error.code === "attachment_mime_extension_mismatch",
      "an executable name is never delivered as a text file",
    )
  } finally {
    await env.cleanup()
  }
})

test("the native resolver refuses a legacy row whose bytes contradict its type before materializing it", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-legacy-")
  try {
    const legacy = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_legacy",
      fileName: "legacy.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })
    const indexPath = path.join(env.workspace.rootDir, ".creator", "chat-attachments", "index.json")
    const storedIndex = JSON.parse(await fs.readFile(indexPath, "utf8")) as {
      attachments: Array<{ id: string; assetRelativePath: string; runId: string | null; consumedAt: string | null }>
    }
    const stored = storedIndex.attachments.find((entry) => entry.id === legacy.id)
    assert.ok(stored, "the legacy fixture row was not stored")
    // The row keeps its honest metadata; only the asset behind it is swapped,
    // which is the shape of a row written before the bytes were ever checked.
    await fs.writeFile(
      path.join(env.workspace.rootDir, stored.assetRelativePath),
      Buffer.from("%PDF-1.4\n1 0 obj\n", "utf8").toString("base64"),
      "utf8",
    )
    const indexBefore = await fs.readFile(indexPath, "utf8")

    await assert.rejects(
      materializeCodevalancheDesktopNativeAttachments({
        workspaceRoot: env.workspace.rootDir,
        runId: "run_legacy",
        attachmentBatchId: "cab_legacy",
        attachmentIds: [legacy.id],
      }),
      (error: unknown) =>
        // The native boundary re-wraps the workspace refusal, carrying the
        // same code and the same message across.
        error instanceof CodevalancheDesktopNativeAttachmentError
        && error.code === "invalid_attachment"
        && /Attachment "legacy\.png": contents are not a valid image\/png/.test(error.message),
      "the native resolver refuses the row instead of writing a file for the runner",
    )

    // Refused before the consumption write and before anything reached disk.
    assert.equal(await fs.readFile(indexPath, "utf8"), indexBefore, "a refused native resolve rewrote the index")
    const nativeRoot = path.join(env.workspace.rootDir, ".creator", "chat-attachments", "native")
    assert.deepEqual(
      await fs.readdir(nativeRoot).catch(() => [] as string[]),
      [],
      "a refused native resolve materialized a run directory",
    )
  } finally {
    await env.cleanup()
  }
})

test("native attachment cleanup removes only expired run directories", async () => {
  const env = await createNativeAttachmentWorkspace("codevalanche-native-attachments-gc-")
  try {
    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: env.workspace.id,
      batchId: "cab_gc",
      fileName: "shot.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })
    await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: env.workspace.rootDir,
      runId: "run_current",
      attachmentBatchId: "cab_gc",
      attachmentIds: [png.id],
    })

    const nativeRoot = path.join(env.workspace.rootDir, ".creator", "chat-attachments", "native")
    const oldRunDir = path.join(nativeRoot, "run_old")
    await fs.mkdir(oldRunDir, { recursive: true })
    await fs.writeFile(path.join(oldRunDir, "stale.txt"), "stale", "utf8")
    const oldTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    await fs.utimes(oldRunDir, oldTime, oldTime)

    const result = await collectExpiredCodevalancheDesktopNativeAttachmentRuns({
      workspaceRoot: env.workspace.rootDir,
      keepRunIds: ["run_current"],
    })
    assert.equal(result.deletedRunIds.includes("run_old"), true)

    const remaining = await fs.readdir(nativeRoot)
    assert.deepEqual(remaining.sort(), ["run_current"])
  } finally {
    await env.cleanup()
  }
})

test("native attachments for adopted workspaces stay in the registry sidecar without dirtying the project", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-native-attachments-adopted-"))
  const adoptedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-native-adopted-project-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Adopted Native Attachments",
      templateId: "general_code_project",
      brief: "Adopted project with sidecar metadata.",
      rootDir: adoptedRoot,
    })
    assert.equal(path.resolve(workspace.rootDir), path.resolve(adoptedRoot))

    const png = await createCodevalancheWorkspaceChatAttachment({
      workspaceId: workspace.id,
      batchId: "cab_adopted",
      fileName: "shot.png",
      mimeType: "image/png",
      contentBase64: REAL_ONE_PIXEL_PNG_BASE64,
    })
    const runDirectory = resolveCodevalancheWorkspaceInternalMetadataPath(
      workspace.rootDir,
      "chat-attachments/native/run_adopted",
    )
    await fs.mkdir(runDirectory, { recursive: true })
    const protectedFile = path.join(adoptedRoot, "protected-user-file.txt")
    const protectedBytes = Buffer.from("must remain byte-identical", "utf8")
    await fs.writeFile(protectedFile, protectedBytes)
    const predictableLegacyTemp = path.join(
      runDirectory,
      `${png.id}-shot.png.tmp-${process.pid}`,
    )
    await fs.link(protectedFile, predictableLegacyTemp)
    const materialized = await materializeCodevalancheDesktopNativeAttachments({
      workspaceRoot: workspace.rootDir,
      runId: "run_adopted",
      attachmentBatchId: "cab_adopted",
      attachmentIds: [png.id],
    })

    assert.equal(materialized.length, 1)
    const absolute = path.resolve(materialized[0]!.absolutePath)
    assert.ok(
      absolute.startsWith(path.resolve(tempRoot) + path.sep),
      "materialized file is physically under Codevalanche's registry sidecar",
    )
    assert.equal(
      absolute.startsWith(path.resolve(adoptedRoot) + path.sep),
      false,
      "Codevalanche runtime files never land in the adopted project",
    )
    await assert.rejects(() => fs.access(path.join(adoptedRoot, ".creator")), /ENOENT/)
    assert.equal(
      sha256(await fs.readFile(protectedFile)),
      sha256(protectedBytes),
      "a pre-existing temp hardlink cannot redirect materialization writes",
    )
    const materializedBytes = await fs.readFile(absolute)
    assert.equal(sha256(materializedBytes), sha256(Buffer.from(REAL_ONE_PIXEL_PNG_BASE64, "base64")))
    assert.equal(path.isAbsolute(materialized[0]!.workspaceRelativePath), true)
    assert.equal(
      path.resolve(materialized[0]!.workspaceRelativePath),
      absolute,
      "the Full-access provider reference remains directly addressable outside the project cwd",
    )
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(adoptedRoot, { recursive: true, force: true })
  }
})
