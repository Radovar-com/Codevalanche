import { test } from "../fixtures/installed"
import { journey, writeTask } from "../lib/user-journeys"

test("T004 @P1 — Codex răspunde și creează exact a.txt", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Codex real încheie tura și a.txt conține exact textul probei.", async () => {
    await writeTask(app, "codex", "T004", "a.txt")
    return "Codex a răspuns, tura s-a încheiat, iar citirea nativă a fișierului a.txt confirmă exact textul cerut."
  })
})
