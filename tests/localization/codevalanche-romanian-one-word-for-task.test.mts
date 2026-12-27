import { localizedTexts } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"

/**
 * 23 Dec 2026: the sidebar said "Sarcini" and the page it opens said "Taskuri",
 * for the same conversations. In Romanian the word on screen is "sarcină".
 */
test("Romanian uses one word for a task", async () => {
  const mixed: string[] = []
  for (const [key, value] of Object.entries(localizedTexts("ro"))) {
    if (/(?<![\p{L}/._-])task(?:ul|uri|urile|ului)?(?![\p{L}/._-])/iu.test(JSON.stringify(value))) mixed.push(`${key}: ${JSON.stringify(value)}`)
  }
  assert.deepEqual(mixed, [])
})
