import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { describeCodevalancheStudioAutomationError } from "../../app/studio/_components/codevalancheStudioAutomationsData.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as messages } from "../../lib/localization/bundles/enStudio.ts"

test("deleting a running automation says to stop it first", () => {
  // The code the native DELETE answers with while a run is on.
  const routes = readFileSync(new URL("../../desktop/domains/automations/src/routes.rs", import.meta.url), "utf8")
  const code = /"DELETE" => \{[\s\S]*?DomainError::new\(409, "([a-z_]+)"\)/u.exec(routes)?.[1]
  assert.equal(describeCodevalancheStudioAutomationError(code, "delete"), messages["studio.remaining.automation.error.runInFlight"])
  assert.equal(describeCodevalancheStudioAutomationError("other", "delete"), messages["studio.remaining.automation.error.deleteFailed"])
})
