import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import test from "node:test"

const root = new URL("../../", import.meta.url)
const source = (path: string) => readFile(new URL(path, root), "utf8")
const absent = (path: string) => assert.rejects(access(new URL(path, root)))

test("universal Codevalanche permission routes and persistence are absent", async () => {
  await Promise.all([
    absent("app/api/codevalanche/workspaces/[workspaceId]/agent-loop/permissions/route.ts"),
    absent("lib/codevalanche/studio/codevalancheStudioPermissionPolicy.ts"),
    absent("app/studio/_components/CodevalancheStudioPermissionModePicker.tsx"),
    absent("app/studio/_components/containers/codevalancheStudioPermissionPolicyController.ts"),
    absent("app/studio/_components/containers/codevalancheStudioPendingComposerPermissionStorage.ts"),
  ])
})
