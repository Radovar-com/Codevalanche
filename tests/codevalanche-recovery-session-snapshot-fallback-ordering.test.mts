import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { buildCodevalancheSessionSnapshot } from "../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { createCodevalancheSessionSnapshotStore } from "../lib/codevalanche/recovery/sessionSnapshotStore.ts"

function snapshot(revision: number, writerId = "writer-a") {
  return buildCodevalancheSessionSnapshot({
    revision, writerId, savedAt: "2026-10-23T09:00:00.000Z",
    project: null, conversationId: `conversation-${revision}`, run: null,
    draft: {
      draftId: "draft-synthetic", body: `draft at revision ${revision}`,
      updatedAt: "2026-10-23T09:00:00.000Z", modelId: "synthetic-model",
      mode: "chat", attachmentIds: [], references: [],
    },
  })
}

for (const damage of ["torn", "missing", "checksum"] as const) {
  for (const [writerId, expected] of [["writer-a", "stale"], ["writer-b", "conflict"]] as const) {
    test(`recovered snapshot fences a delayed ${writerId} save when current is ${damage}`, (t) => {
      const tempParent = path.resolve("_audit-astra/tmp")
      fs.mkdirSync(tempParent, { recursive: true })
      const rootDir = fs.mkdtempSync(path.join(tempParent, "fallback-order-"))
      t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }))
      const store = createCodevalancheSessionSnapshotStore({ rootDir })
      assert.equal(store.save(snapshot(9)).state, "saved")
      assert.equal(store.save(snapshot(10)).state, "saved")
      if (damage === "missing") fs.unlinkSync(store.paths.current)
      if (damage === "torn") fs.writeFileSync(store.paths.current, '{"v":')
      if (damage === "checksum") {
        const envelope = JSON.parse(fs.readFileSync(store.paths.current, "utf8"))
        envelope.snapshot.conversationId = "corrupted"
        fs.writeFileSync(store.paths.current, JSON.stringify(envelope))
      }
      const reopened = createCodevalancheSessionSnapshotStore({ rootDir })
      const recovered = reopened.load()
      assert.equal(recovered.state, "recovered")
      assert.ok(recovered.state === "recovered")
      assert.equal(recovered.snapshot.revision, 9)
      const previousBytes = fs.readFileSync(store.paths.previous, "utf8")
      // A late autosave must use the SAME ordering authority as recovery.
      const result = reopened.save(snapshot(8, writerId))
      assert.equal(result.state, expected)
      assert.ok(result.state === "stale" || result.state === "conflict")
      assert.equal(result.stored.revision, 9)
      const after = reopened.load()
      assert.ok(after.state === "loaded" || after.state === "recovered")
      assert.equal(after.snapshot.draft?.body, "draft at revision 9")
      assert.equal(fs.readFileSync(store.paths.previous, "utf8"), previousBytes)
      // Ordinary progress remains allowed and retains the fallback.
      assert.equal(reopened.save(snapshot(11)).state, "saved")
      const advanced = reopened.load()
      assert.ok(advanced.state === "loaded")
      assert.equal(advanced.snapshot.revision, 11)
      fs.writeFileSync(store.paths.current, "")
      const recoveredAgain = reopened.load()
      assert.ok(recoveredAgain.state === "recovered")
      assert.equal(recoveredAgain.snapshot.revision, 9)
    })
  }
}
