import { test } from "../fixtures/installed"
import { journey, serverTask } from "../lib/user-journeys"

test("T006 @P1 — Serverul Codex supraviețuiește ambelor ture", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Serverul Codex răspunde după prima tură și după încă un mesaj, apoi este vizibil în Preview.", () => serverTask(app, "codex", "T006"))
})
