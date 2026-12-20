import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheWorkspaceProducedAttachmentId,
  buildCodevalancheWorkspaceProducedAttachments,
} from "../../lib/codevalanche/workspace/workspaceProducedAttachments.ts"
import { CodevalancheWorkspaceConversationMessageAttachmentSchema } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"

/**
 * #201 (13 Oct 2026): A RUN THAT CHANGED A FILE WITH A LONG PATH LOST ITS ANSWER.
 *
 * The produced chip's id was `produced:<runId>:<path>`. A run id is 68
 * characters and the persisted message caps an id at 160, so every changed
 * path over ~82 characters failed the whole assistant row's validation: the
 * answer was never persisted and the write was retried forever (3 of the 6
 * runs that finished on the reference system that day, Claude and Codex alike).
 * These tests hold that every chip the builder makes validates against the
 * schema the row is written with, that a short id stays exactly as before
 * (rows already written read back unchanged), and that a long one is stable.
 */

const RUN_ID = `run_${"0123456789abcdef".repeat(4)}`
const WORKSPACE = path.join(os.tmpdir(), "cv-201-workspace")
const plainFile = async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 2048 })

test("#201: a changed path of 180 characters still yields a chip the transcript row accepts", async () => {
  assert.equal(RUN_ID.length, 68)
  const longPath = `desktop/src-tauri/src/${"deeply_nested_module/".repeat(7)}diagram.png`
  assert.ok(longPath.length > 160)

  const [chip] = await buildCodevalancheWorkspaceProducedAttachments({
    workspaceRoot: WORKSPACE, runId: RUN_ID, changedPaths: [longPath], stat: plainFile,
  })

  assert.ok(chip, "the long path still gets its chip")
  assert.ok(chip.id.length <= 160, `id is ${chip.id.length} characters`)
  assert.match(chip.id, /^produced:[0-9a-f]{64}$/u)
  assert.equal(chip.sourcePath, longPath, "the chip still opens the real file")
  assert.equal(CodevalancheWorkspaceConversationMessageAttachmentSchema.safeParse(chip).success, true)

  const [again] = await buildCodevalancheWorkspaceProducedAttachments({
    workspaceRoot: WORKSPACE, runId: RUN_ID, changedPaths: [longPath], stat: plainFile,
  })
  assert.equal(again?.id, chip.id, "re-projecting the same turn gives the same id, so no second chip")
})

test("#201: an id that already fit keeps its readable form, so rows written before read back the same", async () => {
  assert.equal(buildCodevalancheWorkspaceProducedAttachmentId(RUN_ID, "charts/sales.png"), `produced:${RUN_ID}:charts/sales.png`)
  const exactlyAtCap = "a".repeat(160 - `produced:${RUN_ID}:`.length - ".png".length) + ".png"
  assert.equal(buildCodevalancheWorkspaceProducedAttachmentId(RUN_ID, exactlyAtCap).length, 160)
  assert.equal(buildCodevalancheWorkspaceProducedAttachmentId(RUN_ID, exactlyAtCap), `produced:${RUN_ID}:${exactlyAtCap}`)
  assert.notEqual(
    buildCodevalancheWorkspaceProducedAttachmentId(RUN_ID, `x${exactlyAtCap}`),
    buildCodevalancheWorkspaceProducedAttachmentId(`${RUN_ID}x`, exactlyAtCap),
    "run and path stay separate inside the hash",
  )
})

test("#201: a 250-character file name is shortened for the chip but keeps its extension", async () => {
  const fileName = `${"r".repeat(246)}.pdf`
  const [chip] = await buildCodevalancheWorkspaceProducedAttachments({
    workspaceRoot: WORKSPACE, runId: RUN_ID, changedPaths: [`docs/${fileName}`], stat: plainFile,
  })
  assert.ok(chip)
  assert.ok(chip.fileName.length <= 240)
  assert.ok(chip.fileName.endsWith("….pdf"))
  assert.equal(chip.sourcePath, `docs/${fileName}`)
  assert.equal(CodevalancheWorkspaceConversationMessageAttachmentSchema.safeParse(chip).success, true)
})
