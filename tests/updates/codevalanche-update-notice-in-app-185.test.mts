/**
 * #185 (13 Oct 2026): the header's update badge (on the pages outside /studio,
 * for example /account) opened a `window.alert` of English, technical lines:
 * both commits, the update source id, the feed URL and "Manual install is
 * required until a public feed or bounded entitlement delivery path is
 * approved." Now it shows the app's own notice, in the reader's language, with
 * one plain sentence that names only the two versions. Its label is localized
 * too. What it does is unchanged: it tells, it installs nothing.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  buildCodevalancheDesktopUpdateAffordance,
  describeCodevalancheDesktopUpdateNotice,
  type CodevalancheDesktopUpdateStatusLike,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateAffordance.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const STATUS: CodevalancheDesktopUpdateStatusLike = {
  appName: "Codevalanche Desktop",
  currentVersion: "0.2.9222",
  latestVersion: "0.2.9300",
  currentCommit: "273e5ab96",
  latestCommit: "5a7acd4cd",
  updateSource: "hosted-release-feed",
  releasesUrl: "https://updates.example.test/codevalanche/dev.json",
  available: true,
  autoUpdateEnabled: false,
  status: "update_available",
}

test("#185: the notice is one plain sentence naming the two versions, in the reader's language", () => {
  const affordance = buildCodevalancheDesktopUpdateAffordance(STATUS)
  const en = createCodevalancheTranslator("en")
  const english = describeCodevalancheDesktopUpdateNotice(affordance, (key, values) => en.t(key, values))
  assert.equal(english, "Codevalanche 0.2.9300 is available (you have 0.2.9222). For now it has to be installed by hand.")
  const ro = createCodevalancheTranslator("ro")
  assert.equal(
    describeCodevalancheDesktopUpdateNotice(affordance, (key, values) => ro.t(key, values)),
    "Codevalanche 0.2.9300 este disponibil (ai 0.2.9222). Deocamdată trebuie instalat manual.",
  )
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const translator = createCodevalancheTranslator(locale)
    const notice = describeCodevalancheDesktopUpdateNotice(affordance, (key, values) => translator.t(key, values)) ?? ""
    assert.ok(notice.includes("0.2.9300") && notice.includes("0.2.9222"), `${locale}: ${notice}`)
    for (const technical of ["273e5ab96", "5a7acd4cd", "hosted-release-feed", "https://", "entitlement", "studio.update"]) {
      assert.equal(notice.includes(technical), false, `${locale} says no ${technical}: ${notice}`)
    }
  }
})

test("#185: nothing to say while no update is available", () => {
  const hidden = buildCodevalancheDesktopUpdateAffordance({ ...STATUS, available: false })
  assert.equal(describeCodevalancheDesktopUpdateNotice(hidden, () => "unexpected"), null)
})

test("#185: the badge opens the app's notice, never window.alert, and its label is localized", () => {
  const source = fs.readFileSync(path.join(ROOT, "app/_components/GlobalSidebar.tsx"), "utf8")
  assert.equal(/window\.alert\(/u.test(source), false, "no browser alert")
  assert.equal(source.includes("summarizeCodevalancheDesktopUpdateAffordance"), false, "the English detail lines are not shown")
  const open = source.slice(source.indexOf("function openUpdateStatus()"), source.indexOf("const unreadCount"))
  assert.match(open, /describeCodevalancheDesktopUpdateNotice\(updateAffordance, studioT\)/u)
  assert.match(open, /showStudioFeedbackToast\(\{ kind: "success", message \}\)/u)
  assert.match(source, /studioT\("studio\.update\.available\.status", \{ version: updateAffordance\.latestVersion/u)
  assert.equal(/aria-label=\{updateAffordance\.label\}|title=\{updateAffordance\.title\}/u.test(source), false, "no English label on the badge")
})
