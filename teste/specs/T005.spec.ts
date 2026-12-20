import { test } from "../fixtures/installed"
import { journey, writeTask } from "../lib/user-journeys"

test("T005 @P1 — Claude răspunde și creează exact b.txt", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Claude real încheie tura și b.txt conține exact textul probei.", async () => {
    await writeTask(app, "claude-code", "T005", "b.txt")
    return "Claude a răspuns, tura s-a încheiat, iar citirea nativă a fișierului b.txt confirmă exact textul cerut."
  })
})
