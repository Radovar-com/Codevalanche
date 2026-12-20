import { test } from "../fixtures/installed"
import { journey, serverTask } from "../lib/user-journeys"

test("T040 @P2 — Preview-ul deja afișat este verificat direct", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "După cele două ture reale, robotul verifică iframe-ul existent cu URL și marker exacte, folosind controalele Browser doar dacă este necesar.", () => serverTask(app, "claude-code", "T040"))
})
