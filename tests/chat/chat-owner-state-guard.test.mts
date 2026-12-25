import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { AGENT_CHAT_CONTAINER_OWNERS } from "../helpers/agentChatContainerSources.mts"

const root = path.resolve(import.meta.dirname, "../..")
const guard = new URL("../../scripts/disciplina/stare-studio.mjs", import.meta.url)
const { studioStateViolations } = await import(guard.href)

test("the chat container and every extracted owner reject duplicate run and permission state", () => {
  const owners = new Set(AGENT_CHAT_CONTAINER_OWNERS)
  assert.equal(owners.size, 8)
  for (const owner of owners) {
    const actual = readFileSync(path.resolve(root, owner), "utf8")
    assert.deepEqual(studioStateViolations(owner, actual), [], owner)
    for (const field of ["runActiveRef", "nativePermissionReportedRunIdRef"]) {
      const failures = studioStateViolations(owner, `const ${field} = useRef(null)\n${actual}`)
      assert.equal(failures.length, 1, owner + " " + field)
      assert.ok(failures[0].startsWith(owner + ":1 "), failures[0])
    }
  }
})
