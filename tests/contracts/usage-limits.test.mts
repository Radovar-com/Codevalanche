import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { renderUsageLimits, usageLimitsOutput } from "../../scripts/contracts/generate-usage-limits.mjs"
import { renderResetCreditReceipt, resetCreditReceiptOutput } from "../../scripts/contracts/generate-reset-credit-receipt.mjs"
import { buildCodevalancheLimitsPanelModel } from "../../lib/desktop/limits/index.ts"
import { consumeAiConnectionSavedReset } from "../../app/studio/settings/_components/aiConnectionSavedResetsModel.ts"

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r", "")
const folder = "desktop/native/rust/codevalanche-ai-connections/src/usage/"

test("the screen's names of a usage reading are the ones the engine writes", () => {
  assert.equal(renderUsageLimits(read), read(usageLimitsOutput))
  assert.equal(renderResetCreditReceipt(read), read(resetCreditReceiptOutput))
})

/** What both generators write from these sources; two writers of one name that differ are refused in words. */
function rendered(source: (file: string) => string) {
  try {
    return renderUsageLimits(source) + renderResetCreditReceipt(source)
  } catch (refusal) {
    return String(refusal)
  }
}

test("a name changed only in the engine is noticed", () => {
  // Every place that writes a name the screen reads, one change at a time.
  const changes: [file: string, from: string, to: string][] = [
    ["store", '    "fiveHourResetsAt",\n    "overageResetsAt"', '    "fiveHourReset",\n    "overageResetsAt"'],
    ["store", '    "planTier"', '    "plan"'],
    ["store", 'json!({"windowName":', 'json!({"window":'],
    ["store", '        "rateLimitWindows".into(),', '        "windows".into(),'],
    ["store", 'Some("extraUsage")', 'Some("extra")'],
    ["windows", '"usedPercent":number(', '"used":number('],
    ["windows", '"unlimited":unlimited', '"noLimit":unlimited'],
    ["claude_probe", '"outOfCredits":out_of_credits', '"empty":out_of_credits'],
    ["mod", '"resetType":reset_type', '"kind":reset_type'],
    ["mod", '{"availableCount":count,', '{"count":count,'],
    ["mod", 'parsed["observedAt"] =', 'parsed["readAt"] ='],
    ["mod", '"storedUsageBound": bound', '"bound": bound'],
    ["usage_reply", 'pub codex_reset_credits: Value', 'pub resets: Value'],
    ["usage_reply", 'pub local: Option<LocalUsage>', 'pub here: Option<LocalUsage>'],
    ["usage_reply", 'pub codex: Option<CodexUsageCard>', 'pub openai: Option<CodexUsageCard>'],
    ["usage_reply", 'pub rate_limit_windows: Value', 'pub windows: Value'],
    ["mod", 'request.body["creditId"]', 'request.body["id"]'],
    ["reset_credit_receipt", 'pub outcome:', 'pub result:'],
    ["probe", 'Some("noCredit") => "noCredit"', 'Some("none") => "none"'],
  ]
  const committed = read(usageLimitsOutput) + read(resetCreditReceiptOutput)
  for (const [name, from, to] of changes) {
    const source = read(folder + name + ".rs")
    assert.equal(source.split(from).length, 2, from)
    const changed = rendered(file => file.endsWith("/" + name + ".rs") ? source.replace(from, to) : read(file))
    assert.notEqual(changed, committed, to)
  }
})

test("a status this version does not know leaves the limits on screen", () => {
  const nowMs = 1_800_000_000_000
  const model = buildCodevalancheLimitsPanelModel({
    answer: { providers: { codex: { fiveHourStatus: "a_new_status", connectionId: "a".repeat(32),
      rateLimitWindows: [{ windowName: "five_hour", windowMinutes: 300, resetsAt: nowMs / 1000 + 600, usedPercent: 40, observedAt: nowMs }] } } },
    nowMs, t: key => key, presentation: { locale: "en", timeZone: "UTC", hour12: false } as never,
  })
  assert.deepEqual(model.codex.rows.map(row => row.percentLeft), [60])
})

test("using a saved reset takes only an answer the engine gives", async () => {
  const answer = async (body: unknown, status = 200) => await consumeAiConnectionSavedReset(
    (async () => new Response(JSON.stringify(body), { status })) as typeof fetch, "credit", "00000000-0000-4000-8000-000000000001")
  for (const outcome of ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"]) assert.equal(await answer({ ok: true, outcome }), outcome)
  for (const outcome of ["failed", "toString", "", null, 1]) assert.equal(await answer({ ok: true, outcome }), "failed")
  assert.equal(await answer({ ok: false, error: "reset_credit_unknown" }, 404), "noCredit")
  assert.equal(await answer({ ok: true, outcome: "reset" }, 502), "failed")
})
