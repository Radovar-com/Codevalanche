// Maintainer, 24 Nov 2026: say what the app does, never an absolute it cannot keep.
// "Nothing leaves this machine" stood in the installer and "Your voice never
// leaves this machine" in the app while prompts go to the chosen AI provider
// and voice could fall back to a cloud key. No shipped English text may promise
// that nothing or never leaves the computer; each sentence names its condition.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import test from "node:test"

const ABSOLUTE = /\b(?:nothing|never)\s+leaves?\b/iu
const bundles = new URL("../../lib/localization/bundles/", import.meta.url)

test("no English app text promises that nothing or never leaves the computer", () => {
  const offenders: string[] = []
  for (const name of readdirSync(bundles).filter(file => /^en[A-Z].*\.ts$/u.test(file))) {
    for (const [index, line] of readFileSync(new URL(name, bundles), "utf8").split("\n").entries()) {
      if (/^\s*"[^"]+":\s*"/u.test(line) && ABSOLUTE.test(line)) offenders.push(`${name}:${index + 1}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test("the installer's three facts hold no such promise, in any language file it ships", () => {
  const catalog = JSON.parse(readFileSync(new URL("../../desktop/src-tauri/installer-locales.json", import.meta.url), "utf8"))
  for (const [key, translations] of Object.entries<Record<string, string>>(catalog.messages)) {
    assert.doesNotMatch(translations.en, ABSOLUTE, key)
  }
  assert.equal(catalog.messages.CV_TXT_FACT3.en, "No Codevalanche account needed")
  for (const file of ["installer-languages.generated.nsh", "installer-template.nsi"]) {
    const text = readFileSync(new URL(`../../desktop/src-tauri/${file}`, import.meta.url), "utf8")
    assert.doesNotMatch(text, /Nothing leaves this machine/u, file)
    assert.match(text, /LangString CV_TXT_FACT3 \$\{LANG_ENGLISH\} "No Codevalanche account needed"/u, file)
  }
})

test("the voice install point and the local-model step name their condition", () => {
  const text = readFileSync(new URL("enStudio.ts", bundles), "utf8")
  const value = (key: string) => JSON.parse(text.match(new RegExp(`"${key.replaceAll(".", "\\.")}":\\s*("(?:[^"\\\\]|\\\\.)*")`, "u"))![1])
  assert.match(value("studio.remaining.voice.privatePoint"), /^With the speech engine on this computer/u)
  assert.match(value("studio.onboarding.models.local.body"), /^No account\. The model runs on your computer\./u)
})
