import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS, codevalancheCodexAuthFailureKey } from "../../lib/desktop/codevalancheDesktopCodexAuthFailure.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { CODEVALANCHE_LOCALE_KEYS } from "../../lib/localization/codevalancheLocaleKeys.ts"

// A refused Codex sign-in is read in the person's language. Until 27 Nov 2026 the Settings dialog showed
// the route's English `message` as it was. The sentence is now chosen by the route's code.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8")
const bundles = readdirSync(path.join(root, "lib/localization/bundles")).filter(name => /^[A-Za-z]+Settings\.ts$/u.test(name) && !name.includes("ProjectSettingsWindow"))
const value = (source: string, key: string) => new RegExp(`^  "${key.replaceAll(".", "\\.")}": "((?:[^"\\\\]|\\\\.)*)",\\r?$`, "mu").exec(source)?.[1] ?? null

test("every refusal with a sentence of its own is a code the Rust route still answers", () => {
  const route = read("desktop/native/rust/codevalanche-ai-connections/src/accounts/codex.rs")
  for (const code of Object.keys(CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS)) {
    assert.ok(route.includes(`"${code}"`), `${code} is no longer in accounts/codex.rs: the sentence would never be shown`)
  }
})

test("each sentence exists in all seventeen languages and is not the English one copied", () => {
  assert.equal(bundles.length, CODEVALANCHE_UI_LOCALE_TAGS.length)
  const english = read("lib/localization/bundles/enSettings.ts")
  for (const key of Object.values(CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS)) {
    const original = value(english, key)
    assert.ok(original, `${key} is missing from the English bundle`)
    for (const bundle of bundles) {
      const translated = value(read(`lib/localization/bundles/${bundle}`), key)
      assert.ok(translated && translated.trim().length > 0, `${key} is missing from ${bundle}`)
      if (bundle !== "enSettings.ts") assert.notEqual(translated, original, `${key} in ${bundle} is the English sentence`)
      assert.ok(translated!.includes("Codevalanche") || key.endsWith("CredentialsChanged"), `${key} in ${bundle} lost the product's name`)
    }
  }
})

test("each sentence is a key of the inventory, so the localization checks see it", () => {
  const inventory = new Set<string>(CODEVALANCHE_LOCALE_KEYS)
  for (const key of Object.values(CODEVALANCHE_CODEX_AUTH_FAILURE_KEYS)) assert.ok(inventory.has(key), key)
})

test("a code without its own sentence, a sentence, or nothing at all falls back to the plain line", () => {
  assert.equal(codevalancheCodexAuthFailureKey("codex_logout_failed"), "settings.dialog.codexAuthSignOutFailed")
  for (const other of ["unsupported_codex_auth_action", "Invalid request body", "Could not sign out of Codex.", "constructor", "__proto__", "", null, undefined, 42]) {
    assert.equal(codevalancheCodexAuthFailureKey(other), null)
  }
})

test("the Settings dialog no longer copies the route's English message onto the screen", () => {
  const dialog = read("app/studio/_components/CodevalancheStudioSettingsDialog.tsx")
  const start = dialog.indexOf('requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/codex/auth")')
  assert.ok(start > 0)
  const end = dialog.indexOf("const refreshed =", start)
  assert.ok(end > start)
  const request = dialog.slice(start, end)
  assert.match(request, /codevalancheCodexAuthFailureKey\(payload\.error\)/u)
  assert.doesNotMatch(request, /payload\.message \|\|/u)
  assert.doesNotMatch(request, /"Could not update Codex sign-in\."/u)
})
