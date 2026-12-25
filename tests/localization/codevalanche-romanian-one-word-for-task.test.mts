import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

const BUNDLES = path.resolve(import.meta.dirname, "../../lib/localization/bundles")

/**
 * 23 Dec 2026: the sidebar said "Sarcini" and the page it opens said "Taskuri",
 * for the same conversations. In Romanian the word on screen is "sarcină".
 */
test("Romanian uses one word for a task", async () => {
  const mixed: string[] = []
  for (const file of fs.readdirSync(BUNDLES).filter((name) => /^ro[A-Z]?\w*\.ts$/u.test(name))) {
    const module = await import(pathToFileURL(path.join(BUNDLES, file)).href) as Record<string, unknown>
    for (const bundle of Object.values(module)) {
      if (!bundle || typeof bundle !== "object") continue
      for (const [key, value] of Object.entries(bundle)) {
        if (/(?<![\p{L}/._-])task(?:ul|uri|urile|ului)?(?![\p{L}/._-])/iu.test(JSON.stringify(value))) mixed.push(`${file} ${key}: ${JSON.stringify(value)}`)
      }
    }
  }
  assert.deepEqual(mixed, [])
})
