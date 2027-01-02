import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import { inspectUsage } from "../../scripts/localization/audit.mts"
import { listAuditFiles } from "../../scripts/localization/check.mts"
import { CODEVALANCHE_LOCALE_KEY_DEFINITIONS } from "../../scripts/localization/localeKeys.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
// The search takes every text under a section's prefix, so it would hide a text no screen shows.
const SEARCH = "app/studio/settings/_components/codevalancheSettingsSearchSchema.ts"

test("every Settings text is read by a screen or by the engine, not only by the Settings search", () => {
  const files = listAuditFiles(ROOT)
  const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8")
  assert.ok(files.includes(SEARCH))
  const sources = Object.fromEntries(files
    .filter((file) => /^(?:app|components|lib|desktop|web-remote)\/.*\.[cm]?[jt]sx?$/u.test(file) && file !== SEARCH)
    .map((file) => [file, read(file)]))
  const settings = CODEVALANCHE_LOCALE_KEY_DEFINITIONS.filter(({ key }) => /^(?:settings|archive|power)\./u.test(key))
  assert.ok(settings.length > 1000)
  const engine = files.filter((file) => /^desktop\/.*\.rs$/u.test(file)).map(read).join("\n")
  const unread = inspectUsage(settings, sources)
    .filter(({ kind, key }) => kind === "orphan" && !engine.includes(`"${key}"`)).map(({ key }) => key)
  assert.deepEqual(unread, [], "Remove them in every language: node scripts/texts/texts.mjs remove <key>")
})
