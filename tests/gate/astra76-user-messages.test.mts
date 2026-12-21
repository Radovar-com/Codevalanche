import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { ZONES } from "../../scripts/testing/test-organization.mjs"
import { inventory, localeFiles, readLocale, root, scanSource, validateNewSites, validateKeys } from "../../scripts/audit-user-messages.mjs"

test("a deeply nested expression preserves both diagnostic sites in source order", () => {
  const expression = "x + ".repeat(12000) + "x"
  const rows = scanSource("app/deep.ts", 'toast.error("First failure");' + expression + ';toast.error("Last failure")')
  assert.deepEqual(rows.filter(row => row.kind === "ui-sink").map(row => row.expression),
    ['toast.error("First failure")', 'toast.error("Last failure")'])
})

const bundles = new Map(localeFiles.map(locale => [locale, readLocale(locale)]))
// The message inventories (audit/astra-76) were baselines of the private history and are not in the public
// source; the checks that compare against them are skipped until they are regenerated for this repository.
const baselineMissing = !fs.existsSync(`${root}/audit/astra-76/legacy-message-sites.json`)
  ? "message baselines live with the private history (audit/astra-76)" : false
const legacy = baselineMissing ? { sites: [] } : JSON.parse(fs.readFileSync(`${root}/audit/astra-76/legacy-message-sites.json`, "utf8"))
const legacyIds = new Set<string>(legacy.sites)

test("new visible error/warning candidates require a stable code and all 17 direct translations", { skip: baselineMissing }, () => {
  const policyFile = `${root}/audit/astra-76/reviewed-message-adapters.json`
  const adapters = fs.existsSync(policyFile) ? JSON.parse(fs.readFileSync(policyFile, "utf8")) : []
  const contracts = JSON.parse(fs.readFileSync(`${root}/audit/astra-76/message-contracts.json`, "utf8"))
  const failures = validateNewSites(inventory(), legacyIds, bundles, adapters, contracts)
  assert.deepEqual(failures, [], failures.join("\n"))
})

test("guard rejects a new toast, raw API notice, untranslated key and native failure", () => {
  for (const [file, source] of [
    ["app/guard-probe.tsx", 'toast.error("Something went wrong")'],
    ["app/guard-probe.tsx", 'toast["error"]("Cannot open")'],
    ["app/guard-probe.tsx", 'export const message = "Cannot open. Try again."'],
    ["app/guard-probe.tsx", 'setError(payload.error)'],
    ["app/guard-probe.tsx", 'setErrorMessage(payload.error)'],
    ["app/guard-probe.tsx", 'window.alert(payload.error)'],
    ["app/guard-probe.tsx", 'setStatus({ tone: "error", text: payload.error })'],
    ["app/guard-probe.tsx", 'toast.error(t("studio.sideChat.loadFailed") + error.message)'],
    ["app/guard-probe.tsx", 'const view = <p role="alert">{t("studio.sideChat.loadFailed")}{payload.error}</p>'],
    ["app/guard-probe.tsx", 'setWarning(t("studio.guard.newFailure"))'],
    ["app/api/guard-probe/route.ts", 'const value = { error: "New failure without code" }'],
    ["desktop/guard-probe.rs", 'return Err("new failure".to_string());'],
  ]) {
    const failures = validateNewSites(scanSource(file!, source!), new Set(), bundles)
    assert.ok(failures.length > 0, `${file}: mutation must be rejected`)
  }
})

test("guard accepts coded translated copy and rejects a removed translation or changed code", () => {
  const key = "studio.sideChat.loadFailed"
  assert.deepEqual(validateKeys([key], bundles), [])
  const absent = new Map(bundles)
  const ro = new Map(absent.get("ro"))
  ro.delete(key)
  absent.set("ro", ro)
  assert.ok(validateKeys([key], absent).some(message => message.includes("ro")))
  const wrong = new Map(bundles)
  const badRo = new Map(wrong.get("ro"))
  badRo.set(key, { getText: () => '"Mesaj tradus fără cod"' } as never)
  wrong.set("ro", badRo)
  assert.ok(validateKeys([key], wrong).some(message => message.includes("cod diferit")))
})

 test("guard rejects support-code prefix collisions and code-only translations", () => {
  const key = "studio.sideChat.loadFailed"
  for (const bad of ['"Mesaj tradus [CV-CHAT-0010]"', '" [CV-CHAT-001] "']) {
    const changed = new Map(bundles)
    const ro = new Map(changed.get("ro"))
    ro.set(key, { getText: () => bad } as never)
    changed.set("ro", ro)
    assert.ok(validateKeys([key], changed).length > 0, bad)
  }
})

test("message regression lane runs before native prerequisites in npm test", () => {
  // Since 29 Nov 2026 (29e805df1b) the lanes are declared in the suites file, not as npm scripts.
  const suites = JSON.parse(fs.readFileSync(`${root}/scripts/testing/verification-suites.json`, "utf8")).suites
  const lane = JSON.stringify(suites["test:messages"]?.args ?? [])
  // The astra76 tests live in their zone folders (Astra 113); the lane names each folder's glob.
  for (const zone of ZONES.filter(zone => fs.existsSync(`${root}/tests/${zone}`))) {
    if (fs.readdirSync(`${root}/tests/${zone}`).some(file => /^astra76-.*\.test\.mts$/u.test(file))) assert.ok(lane.includes(`tests/${zone}/astra76-*.test.mts`), zone)
  }
  const steps: string[] = suites.pretest.steps
  assert.ok(steps.indexOf("npm run test:messages") >= 0)
  assert.ok(steps.indexOf("npm run test:messages") < steps.indexOf("npm run test:prepare-native"))
})

test("reviewed code emitters require unchanged source and direct translations", { skip: baselineMissing }, () => {
  const contracts = JSON.parse(fs.readFileSync(`${root}/audit/astra-76/message-contracts.json`, "utf8"))
  assert.deepEqual(validateKeys(Object.keys(contracts), bundles, contracts), [])
  const key = "studio.files.saveFailed"
  const changed = { ...contracts, [key]: { ...contracts[key], sourceHash: "not-reviewed" } }
  assert.ok(validateKeys([key], bundles, changed).some(message => message.includes("după revizie")))
})

test("a code added by an adapter cannot bless a new direct untranslated-code-less toast", { skip: baselineMissing }, () => {
  const contracts = JSON.parse(fs.readFileSync(`${root}/audit/astra-76/message-contracts.json`, "utf8"))
  const rows = scanSource("app/new-direct-error.tsx", 'setError(t("studio.files.saveFailed"))')
  assert.ok(validateNewSites(rows, new Set(), bundles, [], contracts).length > 0)
})
