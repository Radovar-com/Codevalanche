/**
 * A DRAFT THAT CANNOT BE SENT IS NOT ACCEPTED AND THEN BOUNCED.
 *
 * Audit 2026-09-11 #14: any `@` chip in the composer refused Send on every
 * harness, and the refusal arrived AFTER Send —
 * `agentChatDesktopProtocolRunLifecycle.ts` answered "The selected harness does
 * not declare native composer-reference delivery. Attach the files directly
 * instead." once the user had already pressed the button.
 *
 * The registry was the place to check whether that is a per-harness fact: it
 * declares `followUp.delivery` for mid-run input and has NO field for composer
 * reference delivery at all, so no harness declares it and none can. The
 * refusal therefore belongs at the composer, where the draft still is — and it
 * stays on the run route too, because a gate that covers one of two entrances
 * is a coincidence rather than a rule.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL,
  harnessDeclaresNativeComposerReferenceDelivery,
} from "../../app/studio/_components/codevalancheStudioComposerReferenceDelivery.ts"
import { CODEVALANCHE_HARNESS_REGISTRY } from "../../lib/ai/codevalancheHarnessRegistry.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8")

test("no registered harness declares native composer-reference delivery", () => {
  for (const harness of CODEVALANCHE_HARNESS_REGISTRY) {
    assert.equal(
      harnessDeclaresNativeComposerReferenceDelivery(harness.id),
      false,
      `${harness.id} must not be claimed to deliver composer references until the registry declares it`,
    )
  }
  assert.equal(harnessDeclaresNativeComposerReferenceDelivery(null), false)
})

test("the run route and the composer refuse with the SAME sentence, from one place", () => {
  const lifecycle = read("app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts")
  assert.equal(
    lifecycle.includes(`"${CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL}"`),
    false,
    "the run route must read the refusal from the shared module, not keep its own copy",
  )
  assert.ok(
    lifecycle.includes("CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL"),
    "the run route keeps its fail-closed gate, reading the shared sentence",
  )
  const panel = read("app/studio/_components/CodevalancheStudioChatPanel.tsx")
  assert.ok(
    panel.includes("CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL"),
    "the composer must carry the refusal BEFORE Send, so the draft is never bounced",
  )
  assert.ok(
    panel.includes("harnessDeclaresNativeComposerReferenceDelivery("),
    "and it must ask the declaration, not hard-code 'never'",
  )
})
